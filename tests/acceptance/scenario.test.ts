import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { parse } from 'yaml';
import { allocateProRata } from '../../src/money.js';
import { approve, createDraft, submitForApproval, type Purpose } from '../../src/events/fund-events.js';
import { postCapitalCall } from '../../src/engines/post-call.js';
import { postDistribution } from '../../src/engines/post-distribution.js';
import { issueDistributionNotices } from '../../src/documents/distribution-notice.js';
import { issueCallNotices } from '../../src/documents/call-notice.js';
import { fileStore } from '../../src/documents/store.js';
import { commitmentBalances, trialBalance } from '../../src/ledger/balances.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from '../helpers.js';
import { approveDistributionPayment, requestDistributionPayment, paymentPayees } from '../../src/engines/post-distribution.js';
import { approveReceipts, callLinesOutstanding, recordReceipts } from '../../src/engines/receipts.js';
import { postJournals } from '../../src/ledger/post.js';
import { createPeriod, startClosing } from '../../src/ledger/periods.js';
import { withActor } from '../../src/db/actor.js';
import { serviceLevels } from '../../src/reporting/service-levels.js';
import { approveClose, prepareClose } from '../../src/close/quarter-end.js';
import { buildCapitalStatements, issueCapitalStatements } from '../../src/documents/capital-statement.js';
import type { AccountRole } from '../../src/ledger/chart.js';
import type { Change } from '../../src/registry/changes.js';

type V = 'LP' | 'TA' | 'TB';
interface QuarterEndStep {
  period: { start: string; end: string };
  banking_verified_for: string[];
  distribution_paid: string;
  journals: Array<{ vehicle: V; date: string; what: string; debit: AccountRole; credit: AccountRole; amount: number }>;
  close_inputs: Record<V, { bank: number; fair_value: number }>;
  expect: {
    allocations: Record<string, Record<string, Record<string, number>>>;
    closing_capital: { A: { LP: number; TA: number; TB: number; total: number } };
    capital_statements_generated: number;
  };
}

// The Milestone 1 acceptance scenario (m1-scenario.yaml) is the definition of done.
// Part 1 checks the scenario's own figures are internally consistent and match the allocation rules,
// so the targets we build against are right. Part 2 lists the end-to-end steps still to be built.

const here = path.dirname(fileURLToPath(import.meta.url));
const scenario = parse(readFileSync(path.join(here, 'm1-scenario.yaml'), 'utf8')) as Scenario;

interface Scenario {
  fund: { commitments: Array<{ investor: string; amount: number }>; total_commitments: number };
  steps: Array<{
    id: string;
    components?: Array<{
      vehicle: string;
      total: number;
      purposes?: Record<string, number>;
      types?: Record<string, number>;
      recallable?: number;
    }>;
    expect: {
      event_total?: number;
      investor_lines?: number;
      lines?: Record<string, Record<string, number>>;
      rounding_residuals?: number;
      undrawn_after?: Record<string, number>;
    };
  }>;
}

const c = (n: number) => BigInt(n);
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const investors = scenario.fund.commitments.map((x) => x.investor);
const commitmentOf = (inv: string) => c(scenario.fund.commitments.find((x) => x.investor === inv)!.amount);
const step = (id: string) => scenario.steps.find((s) => s.id === id)!;

describe('acceptance scenario figures are consistent', () => {
  it('commitments add up to the fund total ($80,000,000)', () => {
    expect(sum(scenario.fund.commitments.map((x) => c(x.amount)))).toBe(c(scenario.fund.total_commitments));
  });

  const call = step('step1_capital_call');

  it('step 1: each vehicle\'s purposes add up to its total, and the vehicles to the event total', () => {
    for (const comp of call.components!) {
      expect(sum(Object.values(comp.purposes!).map(c))).toBe(c(comp.total));
    }
    expect(sum(call.components!.map((x) => c(x.total)))).toBe(c(call.expect.event_total!));
  });

  it('step 1: every expected investor line is the pro rata share of commitments, to the cent', () => {
    const weights = investors.map(commitmentOf);
    let lines = 0;
    let residuals = 0;
    for (const comp of call.components!) {
      const { shares, residual } = allocateProRata(c(comp.total), weights);
      if (residual !== 0n) residuals++;
      const expected = call.expect.lines![comp.vehicle]!;
      investors.forEach((inv, i) => expect(shares[i], `${comp.vehicle} / ${inv}`).toBe(c(expected[inv]!)));
      expect(sum(Object.values(expected).map(c))).toBe(c(comp.total));
      lines += investors.length;
    }
    expect(lines).toBe(call.expect.investor_lines);
    expect(residuals).toBe(call.expect.rounding_residuals);
  });

  it('step 1: Investor A undrawn after the call is commitment less A\'s lines in every vehicle', () => {
    const aCalled = sum(Object.values(call.expect.lines!).map((v) => c(v.A!)));
    expect(commitmentOf('A') - aCalled).toBe(c(call.expect.undrawn_after!.A!));
  });

  const dist = step('step2_distribution');

  it('step 2: distribution lines follow each investor\'s capital in that vehicle, and add up', () => {
    for (const comp of dist.components!) {
      const capitalInVehicle = investors.map((inv) => c(call.expect.lines![comp.vehicle]![inv]!));
      const { shares } = allocateProRata(c(comp.total), capitalInVehicle);
      const expected = dist.expect.lines![comp.vehicle]!;
      investors.forEach((inv, i) => expect(shares[i], `${comp.vehicle} / ${inv}`).toBe(c(expected[inv]!)));
      expect(sum(Object.values(expected).map(c))).toBe(c(comp.total));
    }
  });

  it('step 2: Investor A undrawn rises by A\'s share of the recallable amount', () => {
    const comp = dist.components![0]!;
    const aShareOfRecallable = (c(comp.recallable!) * c(dist.expect.lines![comp.vehicle]!.A!)) / c(comp.total);
    expect(c(call.expect.undrawn_after!.A!) + aShareOfRecallable).toBe(c(dist.expect.undrawn_after!.A!));
  });
});

describe('Milestone 1 end to end', () => {
  let pool: pg.Pool;
  let f: TestFund;
  let callEventId: string;
  let distributionEventId: string;
  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, scenario.fund.commitments.map((x) => ({ investor: x.investor, amountCents: c(x.amount) })));
  });
  afterAll(async () => pool.end());

  it('step 1: the capital call, prepared, approved, posted and noticed — every figure to the cent', async () => {
    const call = step('step1_capital_call');
    const vehicleId = (code: string) => f.vehicles[code as 'LP' | 'TA' | 'TB'].id;

    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2026-12-01', dueDate: '2026-12-15',
      description: 'Acceptance scenario call',
      components: call.components!.map((comp) => ({
        vehicleId: vehicleId(comp.vehicle),
        amounts: Object.entries(comp.purposes!).map(([purpose, amt]) => ({ purpose: purpose as Purpose, amountCents: c(amt) })),
      })),
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await expect(approve(pool, { actor: f.preparer, eventId })).rejects.toThrow(/someone else must approve/);
    await approve(pool, { actor: f.approver, eventId });
    const posted = await postCapitalCall(pool, { actor: f.approver, eventId });
    callEventId = eventId;

    expect(posted.totalCents).toBe(c(call.expect.event_total!));
    expect(posted.investorLines).toBe(call.expect.investor_lines);
    expect(posted.positionsCreated).toBe(15);
    expect(posted.roundingAdjustments).toBe(call.expect.rounding_residuals);

    // Every investor line, by vehicle and investor, exactly as the scenario expects.
    const { rows } = await pool.query<{ code: string; legal_name: string; amount_cents: bigint }>(
      `SELECT v.code, ie.legal_name, il.amount_cents
       FROM investor_line il
       JOIN event_component ec ON ec.id = il.component_id JOIN vehicle v ON v.id = ec.vehicle_id
       JOIN position p ON p.id = il.position_id JOIN commitment cm ON cm.id = p.commitment_id
       JOIN investor_entity ie ON ie.id = cm.investor_entity_id
       WHERE ec.fund_event_id = $1`, [eventId]);
    for (const [vehicle, byInvestor] of Object.entries(call.expect.lines!)) {
      for (const [inv, amt] of Object.entries(byInvestor)) {
        const line = rows.find((r) => r.code === vehicle && r.legal_name === `Investor ${inv} Pty Ltd`);
        expect(line?.amount_cents, `${vehicle} / ${inv}`).toBe(c(amt));
      }
    }

    for (const v of ['LP', 'TA', 'TB'] as const) {
      expect((await trialBalance(pool, f.vehicles[v].id, '2026-12-31')).netCents).toBe(0n);
    }
    const a = (await commitmentBalances(pool, f.fundId)).find((b) => b.commitmentId === f.commitments.A)!;
    expect(a.undrawnCents).toBe(c(call.expect.undrawn_after!.A!));

    const notices = await issueCallNotices(pool, {
      actor: f.approver, eventId, store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-m1-'))),
    });
    expect(notices).toHaveLength(5);
    expect(notices.find((n) => n.commitmentId === f.commitments.A)!.totalCents).toBe(140_000_000n); // $1,400,000.00
  });

  it('step 2: the Trust A distribution, split by capital in Trust A, recallable added back — every figure to the cent', async () => {
    const dist = step('step2_distribution');
    const comp = dist.components![0]!;
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'distribution', eventDate: '2026-12-10',
      description: 'Acceptance scenario distribution',
      components: [{
        vehicleId: f.vehicles[comp.vehicle as 'TA'].id,
        amounts: [{ purpose: 'return_of_capital', amountCents: c(comp.types!.return_of_capital!), recallableCents: c(comp.recallable!) }],
      }],
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    const posted = await postDistribution(pool, { actor: f.approver, eventId });
    distributionEventId = eventId;
    expect(posted.totalCents).toBe(c(comp.total));
    expect(posted.roundingAdjustments).toBe(0);

    const { rows } = await pool.query<{ legal_name: string; amount_cents: bigint }>(
      `SELECT ie.legal_name, il.amount_cents
       FROM investor_line il
       JOIN event_component ec ON ec.id = il.component_id
       JOIN position p ON p.id = il.position_id JOIN commitment cm ON cm.id = p.commitment_id
       JOIN investor_entity ie ON ie.id = cm.investor_entity_id
       WHERE ec.fund_event_id = $1`, [eventId]);
    for (const [inv, amt] of Object.entries(dist.expect.lines!.TA!)) {
      expect(rows.find((r) => r.legal_name === `Investor ${inv} Pty Ltd`)?.amount_cents, inv).toBe(c(amt));
    }
    expect((await trialBalance(pool, f.vehicles.TA.id, '2026-12-31')).netCents).toBe(0n);
    const a = (await commitmentBalances(pool, f.fundId)).find((b) => b.commitmentId === f.commitments.A)!;
    expect(a.undrawnCents).toBe(c(dist.expect.undrawn_after!.A!));

    const notices = await issueDistributionNotices(pool, {
      actor: f.approver, eventId, store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-m1-'))),
    });
    expect(notices).toHaveLength(5);
  });
  it('step 3: receipts, operations, quarter-end close with every check, capital statements — every figure to the cent', async () => {
    const qe = step('step3_quarter_end') as unknown as QuarterEndStep;
    const reg = (change: Change) => viaRegistry(pool, f.preparer, f.approver, change);

    // Receipts: every call line received in full.
    const lines = await callLinesOutstanding(pool, callEventId);
    const batch = await recordReceipts(pool, {
      actor: f.preparer,
      receipts: lines.map((l) => ({ investorLineId: l.investorLineId, amountCents: l.outstandingCents, receivedDate: '2026-12-08' })),
    });
    await approveReceipts(pool, { actor: f.approver, batchId: batch });

    // Operations for the quarter, each a balanced journal approved by a second person.
    await postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: qe.journals.map((j) => {
        const v = f.vehicles[j.vehicle];
        return {
          vehicleId: v.id, date: j.date, description: j.what, sourceType: 'manual' as const,
          lines: [
            { accountId: v.accounts[j.debit], amountCents: c(j.amount) },
            { accountId: v.accounts[j.credit], amountCents: -c(j.amount) },
          ],
        };
      }),
    });

    // Pay the Trust A distribution — only possible once every payee's bank details are verified.
    for (const inv of qe.banking_verified_for) {
      const ent = (await pool.query('SELECT investor_entity_id FROM commitment WHERE id = $1', [f.commitments[inv]])).rows[0].investor_entity_id;
      await reg({ kind: 'update_investor_entity', investorEntityId: ent,
        bank: { accountName: `Investor ${inv} Pty Ltd`, bsb: '062-000', accountNumber: `9000000${investors.indexOf(inv)}` } });
      await reg({ kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback' });
    }
    const paymentId = await requestDistributionPayment(pool, { actor: f.preparer, eventId: distributionEventId, paymentDate: qe.distribution_paid });
    await approveDistributionPayment(pool, { actor: f.approver, paymentId, reviewedFingerprint: (await paymentPayees(pool, paymentId)).fingerprint });

    // Close each vehicle: prepared by one person, approved by another; checks must pass before the period locks.
    for (const v of ['LP', 'TA', 'TB'] as const) {
      await startClosing(pool, { actor: f.preparer, periodId: f.vehicles[v].periodId });
      const inputs = qe.close_inputs[v];
      const closeId = await prepareClose(pool, {
        actor: f.preparer, periodId: f.vehicles[v].periodId,
        bankStatementBalanceCents: c(inputs.bank), investmentsFairValueCents: c(inputs.fair_value),
      });
      const result = await approveClose(pool, { actor: f.approver, closeId });
      expect(result.checks.every((x) => x.passed), `${v} checks`).toBe(true);
      const status = (await pool.query('SELECT status FROM period WHERE id = $1', [f.vehicles[v].periodId])).rows[0].status;
      expect(status).toBe('locked');
    }

    // Each investor's share of each result, by vehicle.
    for (const [vehicle, byRole] of Object.entries(qe.expect.allocations)) {
      for (const [role, byInvestor] of Object.entries(byRole)) {
        for (const [inv, expected] of Object.entries(byInvestor)) {
          const { rows } = await pool.query<{ s: string }>(
            `SELECT (-coalesce(sum(l.amount_cents), 0))::text AS s
             FROM journal_line l JOIN account a ON a.id = l.account_id JOIN position p ON p.id = l.position_id
             WHERE a.role = $1 AND p.vehicle_id = $2 AND p.commitment_id = $3`,
            [role, f.vehicles[vehicle as 'LP' | 'TA' | 'TB'].id, f.commitments[inv]]);
          expect(BigInt(rows[0]!.s), `${vehicle} ${role} ${inv}`).toBe(c(expected));
        }
      }
    }

    // Capital statements.
    const statements = await buildCapitalStatements(pool, { fundId: f.fundId, periodEnd: qe.period.end });
    expect(statements).toHaveLength(qe.expect.capital_statements_generated);
    const a = statements.find((st) => st.commitmentId === f.commitments.A)!;
    const exp = qe.expect.closing_capital.A;
    const closing = (name: string) => a.vehicles.find((v) => v.vehicleName.endsWith(name))!.closingCents;
    expect([closing('LP'), closing('Trust A'), closing('Trust B'), a.total.closingCents])
      .toEqual([c(exp.LP), c(exp.TA), c(exp.TB), c(exp.total)]);
    // First quarter of the fund, inside FY2027: year to date equals the quarter.
    expect(a.yearStart).toBe('2026-07-01');
    expect(a.yearToDate.total.closingCents).toBe(c(exp.total));
    expect(a.undrawnCents).toBe(c(step('step2_distribution').expect.undrawn_after!.A!));
    const issued = await issueCapitalStatements(pool, {
      actor: f.approver, fundId: f.fundId, periodEnd: qe.period.end,
      store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-m1-'))),
    });
    expect(issued).toHaveLength(5);
  });
  it('step 4: every control refuses, with a clear reason, and every refusal is recorded (who, what, when, why)', async () => {
    const cases = (scenario.steps.find((x) => x.id === 'step4_break_every_control') as unknown as { cases: string[] }).cases;
    const tested: string[] = [];
    const store = fileStore(await mkdtemp(path.join(tmpdir(), 'helios-m1-step4-')));
    const reg = (change: Change) => viaRegistry(pool, f.preparer, f.approver, change);
    const lp = f.vehicles.LP;

    /** The action must be refused with a reason matching `reason`, and a refusal record must name the actor and the action. */
    async function refused(name: string, actor: string, action: string | null, attempt: () => Promise<unknown>, reason: RegExp) {
      const before = (await pool.query<{ n: string }>('SELECT max(id)::text AS n FROM control_refusal')).rows[0]!.n ?? '0';
      await expect(attempt(), name).rejects.toThrow(reason);
      const rec = (await pool.query<{ actor_id: string; action: string | null; reason: string }>(
        'SELECT actor_id, action, reason FROM control_refusal WHERE id > $1 ORDER BY id', [before])).rows;
      expect(rec, `${name}: exactly one refusal record`).toHaveLength(1);
      expect(rec[0]!.actor_id, name).toBe(actor);
      expect(rec[0]!.action, name).toBe(action);
      expect(rec[0]!.reason, name).toMatch(reason);
      tested.push(name);
    }

    // A new quarter for every vehicle, so the controls below are tested against an open period too.
    for (const v of ['LP', 'TA', 'TB'] as const) {
      await createPeriod(pool, { actor: f.preparer, vehicleId: f.vehicles[v].id, startDate: '2027-01-01', endDate: '2027-03-31' });
    }

    // 1. The preparer cannot approve their own fund event.
    const call2 = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2027-01-15', description: 'Over-call attempt',
      components: [{ vehicleId: lp.id, amounts: [{ purpose: 'investment', amountCents: 100_000_000_00n }] }],
    });
    await submitForApproval(pool, { actor: f.preparer, eventId: call2 });
    await refused('self_approval_of_fund_event', f.preparer, 'approve', () => approve(pool, { actor: f.preparer, eventId: call2 }), /someone else must approve/);

    // 2. A journal that does not balance never posts.
    await refused('unbalanced_journal', f.preparer, 'postJournals', () => postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [{ vehicleId: lp.id, date: '2027-01-20', description: 'Unbalanced', sourceType: 'manual',
        lines: [{ accountId: lp.accounts.investments_cost, amountCents: 100_00n }, { accountId: lp.accounts.cash, amountCents: -99_99n }] }],
    }), /does not balance: debits exceed credits by \$0\.01/);

    // 3. A call beyond what investors have left to give is refused, even when properly approved.
    await approve(pool, { actor: f.approver, eventId: call2 });
    await refused('call_beyond_commitment', f.approver, 'postCapitalCall', () => postCapitalCall(pool, { actor: f.approver, eventId: call2 }),
      /Investor A Pty Ltd would be called \$4,325,000\.00 beyond its commitment of \$12,000,000\.00/);

    // 4. Posted journals cannot be edited or deleted, by anyone.
    const posted = (await pool.query<{ id: string }>(`SELECT id FROM journal WHERE vehicle_id = $1 AND source_type = 'manual' LIMIT 1`, [lp.id])).rows[0]!.id;
    await refused('edit_posted_journal', f.approver, 'editJournal', () => withActor(pool, f.approver, (cl) => cl.query("UPDATE journal SET description = 'Edited' WHERE id = $1", [posted]), 'editJournal'),
      /append-only|cannot be changed|refused/i);
    tested.pop();
    await refused('edit_posted_journal', f.approver, 'deleteJournalLine', () => withActor(pool, f.approver, (cl) => cl.query('DELETE FROM journal_line WHERE journal_id = $1', [posted]), 'deleteJournalLine'),
      /append-only|cannot be changed|refused/i);

    // 5. Nothing posts into a locked period.
    await refused('post_into_locked_period', f.preparer, 'postJournals', () => postJournals(pool, {
      actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [{ vehicleId: lp.id, date: '2026-12-15', description: 'Late entry', sourceType: 'manual',
        lines: [{ accountId: lp.accounts.cash, amountCents: 1_00n }, { accountId: lp.accounts.interest_income, amountCents: -1_00n }] }],
    }), /period covering 2026-12-15 is locked/);

    // 6. A close whose bank tie-out fails posts nothing and does not lock, so statements cannot be issued.
    await postJournals(pool, { actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
      journals: [{ vehicleId: lp.id, date: '2027-02-01', description: 'Interest', sourceType: 'manual',
        lines: [{ accountId: lp.accounts.cash, amountCents: 10_000_00n }, { accountId: lp.accounts.interest_income, amountCents: -10_000_00n }] }] });
    const q2Period = (await pool.query<{ id: string }>(`SELECT id FROM period WHERE vehicle_id = $1 AND start_date = '2027-01-01'`, [lp.id])).rows[0]!.id;
    await startClosing(pool, { actor: f.preparer, periodId: q2Period });
    const badClose = await prepareClose(pool, { actor: f.preparer, periodId: q2Period, bankStatementBalanceCents: 0n, investmentsFairValueCents: 5_300_000_00n });
    const journalsBefore = (await pool.query('SELECT count(*) AS n FROM journal')).rows[0].n;
    await refused('issue_statement_with_failed_tie_out', f.approver, 'approveClose', () => approveClose(pool, { actor: f.approver, closeId: badClose }),
      /Bank ties to statement: Ledger cash \$130,000\.00; bank statement \$0\.00/);
    expect((await pool.query('SELECT count(*) AS n FROM journal')).rows[0].n).toBe(journalsBefore);
    tested.pop();
    await refused('issue_statement_with_failed_tie_out', f.approver, 'issueCapitalStatements', () => issueCapitalStatements(pool, { actor: f.approver, fundId: f.fundId, periodEnd: '2027-03-31', store }), /closed and locked; not yet: LP, TA, TB/);

    // 7. Money is never paid to bank details that have not been verified (changing them clears verification).
    const dist2 = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'distribution', eventDate: '2027-02-15', description: 'Distribution 2',
      components: [{ vehicleId: f.vehicles.TA.id, amounts: [{ purpose: 'return_of_capital', amountCents: 100_000_00n }] }],
    });
    await submitForApproval(pool, { actor: f.preparer, eventId: dist2 });
    await approve(pool, { actor: f.approver, eventId: dist2 });
    await postDistribution(pool, { actor: f.approver, eventId: dist2 });
    const entA = (await pool.query('SELECT investor_entity_id FROM commitment WHERE id = $1', [f.commitments.A])).rows[0].investor_entity_id;
    await reg({ kind: 'update_investor_entity', investorEntityId: entA, bank: { accountName: 'Investor A Pty Ltd', bsb: '062-000', accountNumber: '99999999' } });
    const pay2 = await requestDistributionPayment(pool, { actor: f.preparer, eventId: dist2, paymentDate: '2027-02-20' });
    await refused('payment_to_unverified_bank_details', f.approver, 'approveDistributionPayment', async () => approveDistributionPayment(pool, { actor: f.approver, paymentId: pay2, reviewedFingerprint: (await paymentPayees(pool, pay2)).fingerprint }), /bank details are not verified for Investor A Pty Ltd/);

    expect([...new Set(tested)].sort()).toEqual([...cases].sort());

    // Refusal records are themselves append-only.
    await expect(withActor(pool, f.approver, (cl) => cl.query('DELETE FROM control_refusal'))).rejects.toThrow();
  });

  it('service levels are measured by the system from its own records', async () => {
    const sl = await serviceLevels(pool, f.fundId);
    const call = sl.events.find((e) => e.eventId === callEventId)!;
    const dist = sl.events.find((e) => e.eventId === distributionEventId)!;
    for (const e of [call, dist]) {
      expect(e.noticesIssuedAt).not.toBeNull();
      expect(e.approvalToNoticesSeconds).toBeGreaterThanOrEqual(0);
    }
    const q = sl.periods.find((p) => p.periodEnd === '2026-12-31')!;
    expect(q.allLockedAt).not.toBeNull();
    expect(q.statementsIssuedAt).not.toBeNull();
    expect(q.statementsIssuedAt!.getTime()).toBeGreaterThanOrEqual(q.allLockedAt!.getTime());
    expect(q.statementsDueDate).toBe('2027-01-30');
    expect(q.deadlineStatus).toBe('met');
    expect(sl.restatements).toBe(0);
  });
});
