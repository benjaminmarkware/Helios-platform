import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { parse } from 'yaml';
import { allocateProRata } from '../src/money.js';
import { commitmentBalances, positionCapital, trialBalance } from '../src/ledger/balances.js';
import { LedgerError } from '../src/ledger/errors.js';
import { postJournals, reverseJournal } from '../src/ledger/post.js';
import { reopenPeriod, startClosing } from '../src/ledger/periods.js';
import { approveClose, prepareClose } from '../src/close/quarter-end.js';
import { createPosition, createTestFund, createUser, makePool, type TestFund } from './helpers.js';

let pool: pg.Pool;
beforeAll(() => { pool = makePool(); });
afterAll(async () => pool.end());

const journalCount = async () => Number((await pool.query('SELECT count(*) AS n FROM journal')).rows[0].n);

/** A simple two-line expense journal in a vehicle. */
const expense = (f: TestFund, v: 'LP' | 'TA' | 'TB', cents: bigint, date = '2026-11-15') => ({
  vehicleId: f.vehicles[v].id,
  date,
  description: 'Audit fee',
  sourceType: 'manual' as const,
  lines: [
    { accountId: f.vehicles[v].accounts.fund_expenses, amountCents: cents },
    { accountId: f.vehicles[v].accounts.accrued_expenses, amountCents: -cents },
  ],
});

describe('posting service', () => {
  it('stops self-approval before anything reaches the database', async () => {
    const f = await createTestFund(pool);
    await expect(postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.preparer, journals: [expense(f, 'LP', 100n)],
    })).rejects.toThrow(LedgerError);
  });

  it('explains an unbalanced journal in dollars', async () => {
    const f = await createTestFund(pool);
    const bad = expense(f, 'LP', 100_00n);
    bad.lines[1]!.amountCents = -99_99n;
    await expect(postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver, journals: [bad],
    })).rejects.toThrow('does not balance: debits exceed credits by $0.01');
  });

  it('posts several vehicles\' journals together, or none of them', async () => {
    const f = await createTestFund(pool);
    const before = await journalCount();
    // The second journal is dated outside any period, so the whole posting must fail.
    await expect(postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [expense(f, 'LP', 500n), expense(f, 'TA', 500n, '2027-02-01')],
    })).rejects.toThrow(/No accounting period covers 2027-02-01/);
    expect(await journalCount()).toBe(before);

    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [expense(f, 'LP', 500n), expense(f, 'TA', 500n)],
    });
    expect(await journalCount()).toBe(before + 2);
  });
});

describe('reversals', () => {
  it('posts the exact mirror image, once, and leaves the original untouched', async () => {
    const f = await createTestFund(pool);
    const [original] = await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver, journals: [expense(f, 'LP', 12_345n)],
    });
    const reversal = await reverseJournal(pool, {
      actor: f.preparer, journalId: original!, reason: 'Invoice belonged to Trust A', preparedBy: f.preparer, approvedBy: f.approver,
    });

    const tb = await trialBalance(pool, f.vehicles.LP.id, '2026-12-31');
    expect(tb.rows.every((r) => r.balanceCents === 0n)).toBe(true);
    const orig = await pool.query('SELECT count(*) AS n FROM journal_line WHERE journal_id = $1', [original]);
    expect(Number(orig.rows[0].n)).toBe(2);

    await expect(reverseJournal(pool, {
      actor: f.preparer, journalId: original!, reason: 'again', preparedBy: f.preparer, approvedBy: f.approver,
    })).rejects.toThrow('already been reversed');
    await expect(reverseJournal(pool, {
      actor: f.preparer, journalId: reversal, reason: 'undo', preparedBy: f.preparer, approvedBy: f.approver,
    })).rejects.toThrow('cannot itself be reversed');
  });

  it('needs a reason', async () => {
    const f = await createTestFund(pool);
    const [id] = await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver, journals: [expense(f, 'LP', 1n)],
    });
    await expect(reverseJournal(pool, {
      actor: f.preparer, journalId: id!, reason: '  ', preparedBy: f.preparer, approvedBy: f.approver,
    })).rejects.toThrow('needs a reason');
  });
});

describe('trial balance', () => {
  it('always nets to zero and respects the as-at date', async () => {
    const f = await createTestFund(pool);
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [expense(f, 'TB', 1_000n, '2026-10-15'), expense(f, 'TB', 2_000n, '2026-12-15')],
    });
    const nov = await trialBalance(pool, f.vehicles.TB.id, '2026-11-30');
    const dec = await trialBalance(pool, f.vehicles.TB.id, '2026-12-31');
    const fees = (tb: typeof nov) => tb.rows.find((r) => r.role === 'fund_expenses')!.balanceCents;
    expect(fees(nov)).toBe(1_000n);
    expect(fees(dec)).toBe(3_000n);
    expect(nov.netCents).toBe(0n);
    expect(dec.netCents).toBe(0n);
  });
});

describe('period lifecycle', () => {
  it('open -> closing -> locked by an approved close -> reopened with a second approver', async () => {
    const f = await createTestFund(pool);
    const pid = f.vehicles.LP.periodId;
    const prepare = () => prepareClose(pool, {
      actor: f.preparer, periodId: pid, bankStatementBalanceCents: 0n, investmentsFairValueCents: 0n,
    });
    await expect(prepare()).rejects.toThrow('Start closing the period');
    await startClosing(pool, { actor: f.preparer, periodId: pid });
    const closeId = await prepare();
    await expect(approveClose(pool, { actor: f.preparer, closeId })).rejects.toThrow('someone else must approve');
    await approveClose(pool, { actor: f.approver, closeId });
    await expect(postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver, journals: [expense(f, 'LP', 1n)],
    })).rejects.toThrow('is locked');
    await expect(reopenPeriod(pool, {
      actor: f.preparer, periodId: pid, requestedBy: f.preparer, approvedBy: f.preparer, reason: 'Late invoice',
    })).rejects.toThrow('approver other than the requester');
    await reopenPeriod(pool, {
      actor: f.approver, periodId: pid, requestedBy: f.preparer, approvedBy: f.approver, reason: 'Late invoice',
    });
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver, journals: [expense(f, 'LP', 1n)],
    });
  });
});

// ---------------------------------------------------------------------------------------------
// The acceptance scenario's call and distribution, posted by hand as journals (the engines that
// will produce these journals come in build steps 4 and 5). Proves the ledger and the derived
// balances give exactly the expected undrawn figures.
// ---------------------------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const scenario = parse(readFileSync(path.join(here, 'acceptance', 'm1-scenario.yaml'), 'utf8'));
type Lines = Record<string, Record<string, number>>;

describe('acceptance figures through the ledger', () => {
  let f: TestFund;
  const positions: Record<string, Record<string, string>> = {}; // vehicle -> investor -> position id
  const investors: string[] = scenario.fund.commitments.map((c: { investor: string }) => c.investor);

  beforeAll(async () => {
    f = await createTestFund(pool, scenario.fund.commitments.map((c: { investor: string; amount: number }) => ({
      investor: c.investor, amountCents: BigInt(c.amount),
    })));
    for (const v of ['LP', 'TA', 'TB'] as const) {
      positions[v] = {};
      for (const inv of investors) positions[v]![inv] = await createPosition(pool, f.preparer, f.commitments[inv]!, f.vehicles[v].id);
    }
  });

  it('step 1 call: undrawn after the call matches the scenario', async () => {
    const call = scenario.steps.find((s: { id: string }) => s.id === 'step1_capital_call');
    const lines: Lines = call.expect.lines;
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: (['LP', 'TA', 'TB'] as const).map((v) => {
        const total = investors.reduce((s, inv) => s + BigInt(lines[v]![inv]!), 0n);
        return {
          vehicleId: f.vehicles[v].id, date: '2026-12-01', description: `Capital call - ${v}`, sourceType: 'capital_call' as const,
          lines: [
            { accountId: f.vehicles[v].accounts.call_receivable, amountCents: total },
            ...investors.map((inv) => ({
              accountId: f.vehicles[v].accounts.contributed_capital,
              amountCents: -BigInt(lines[v]![inv]!),
              positionId: positions[v]![inv]!,
            })),
          ],
        };
      }),
    });

    const balances = await commitmentBalances(pool, f.fundId);
    const a = balances.find((b) => b.commitmentId === f.commitments.A)!;
    expect(a.undrawnCents).toBe(BigInt(call.expect.undrawn_after.A));
    const totalContributed = balances.reduce((s, b) => s + b.contributedCents, 0n);
    expect(totalContributed).toBe(BigInt(call.expect.event_total));
  });

  it('step 2 distribution: allocated by capital in Trust A; recallable share added back to undrawn', async () => {
    const dist = scenario.steps.find((s: { id: string }) => s.id === 'step2_distribution');
    const comp = dist.components[0];
    const lines: Lines = dist.expect.lines;
    const ta = f.vehicles.TA;

    // The distribution basis is each investor's net contributed capital in Trust A.
    const cap = await positionCapital(pool, ta.id);
    const capOf = (inv: string) => cap.find((p) => p.positionId === positions.TA![inv])!.netContributedCents;
    const { shares } = allocateProRata(BigInt(comp.total), investors.map(capOf));
    investors.forEach((inv, i) => expect(shares[i]).toBe(BigInt(lines.TA![inv]!)));

    const total = BigInt(comp.total);
    const recallable = BigInt(comp.recallable);
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [{
        vehicleId: ta.id, date: '2026-12-10', description: 'Distribution - return of capital', sourceType: 'distribution',
        lines: [
          ...investors.flatMap((inv) => {
            const amt = BigInt(lines.TA![inv]!);
            const rec = recallable * amt / total;
            return [
              { accountId: ta.accounts.distributions_roc_recallable, amountCents: rec, positionId: positions.TA![inv]! },
              { accountId: ta.accounts.distributions_roc, amountCents: amt - rec, positionId: positions.TA![inv]! },
            ];
          }),
          { accountId: ta.accounts.distributions_payable, amountCents: -total },
        ],
      }],
    });

    const a = (await commitmentBalances(pool, f.fundId)).find((b) => b.commitmentId === f.commitments.A)!;
    expect(a.undrawnCents).toBe(BigInt(dist.expect.undrawn_after.A));
    for (const v of ['LP', 'TA', 'TB'] as const) {
      expect((await trialBalance(pool, f.vehicles[v].id, '2026-12-31')).netCents).toBe(0n);
    }
  });
});
