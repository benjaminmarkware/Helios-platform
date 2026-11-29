import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withActor } from '../src/db/actor.js';
import { approveClose, prepareClose } from '../src/close/quarter-end.js';
import { createPosition, createTestFund, makePool, postJournal, type TestFund } from './helpers.js';

// These tests prove the ledger rules are enforced by the DATABASE itself,
// so no application bug can post an unbalanced, partial, edited or unapproved journal.

let pool: pg.Pool;
let f: TestFund;
let posA: string; // Investor A's position in the LP

beforeAll(async () => {
  pool = makePool();
  f = await createTestFund(pool, [{ investor: 'A', amountCents: 1_200_000_000n }]);
  posA = await createPosition(pool, f.preparer, f.commitments.A!, f.vehicles.LP.id);
});
afterAll(async () => pool.end());

const lp = () => f.vehicles.LP;
const callJournal = (amount: bigint, overrides: Partial<Parameters<typeof postJournal>[1]> = {}) =>
  postJournal(pool, {
    actor: f.preparer,
    vehicleId: lp().id,
    periodId: lp().periodId,
    date: '2026-12-01',
    preparedBy: f.preparer,
    approvedBy: f.approver,
    sourceType: 'capital_call',
    lines: [
      { accountId: lp().accounts.call_receivable!, amountCents: amount },
      { accountId: lp().accounts.contributed_capital!, amountCents: -amount, positionId: posA },
    ],
    ...overrides,
  });

/** Closes a period through the real quarter-end close (prepared by one person, approved by another). */
async function closePeriod(g: TestFund, periodId: string, bankCents: bigint) {
  const closeId = await prepareClose(pool, {
    actor: g.preparer, periodId, bankStatementBalanceCents: bankCents, investmentsFairValueCents: 0n,
  });
  await approveClose(pool, { actor: g.approver, closeId });
}

const countJournals = async () =>
  Number((await pool.query('SELECT count(*) AS n FROM journal')).rows[0].n);

describe('posting', () => {
  it('posts a balanced, approved journal', async () => {
    const id = await callJournal(75_000_000n);
    const { rows } = await pool.query('SELECT sum(amount_cents)::bigint AS s, count(*) AS n FROM journal_line WHERE journal_id = $1', [id]);
    expect(rows[0].s).toBe(0n);
    expect(Number(rows[0].n)).toBe(2);
  });

  it('refuses an unbalanced journal and writes nothing at all', async () => {
    const before = await countJournals();
    await expect(
      callJournal(0n, {
        lines: [
          { accountId: lp().accounts.call_receivable!, amountCents: 75_000_000n },
          { accountId: lp().accounts.contributed_capital!, amountCents: -74_999_999n, positionId: posA },
        ],
      }),
    ).rejects.toThrow(/debits and credits differ by 1 cents/);
    expect(await countJournals()).toBe(before);
  });

  it('refuses a journal with a single line', async () => {
    await expect(
      callJournal(0n, { lines: [{ accountId: lp().accounts.cash!, amountCents: 100n }] }),
    ).rejects.toThrow(/at least two lines/);
  });

  it('refuses zero-amount lines', async () => {
    await expect(
      callJournal(0n, {
        lines: [
          { accountId: lp().accounts.cash!, amountCents: 0n },
          { accountId: lp().accounts.call_receivable!, amountCents: 0n },
        ],
      }),
    ).rejects.toThrow(/journal_line_amount_cents_check/);
  });

  it('is all-or-nothing: a bad line anywhere rolls back the whole journal', async () => {
    const before = await countJournals();
    await expect(
      callJournal(0n, {
        lines: [
          { accountId: lp().accounts.call_receivable!, amountCents: 100n },
          { accountId: lp().accounts.contributed_capital!, amountCents: -100n }, // missing position
        ],
      }),
    ).rejects.toThrow(/needs an investor position/);
    expect(await countJournals()).toBe(before);
  });
});

describe('maker-checker', () => {
  it('refuses a journal approved by its own preparer', async () => {
    await expect(callJournal(100n, { approvedBy: f.preparer })).rejects.toThrow(/journal_maker_checker/);
  });

  it('refuses a commitment written directly, outside an approved registry change', async () => {
    await expect(
      withActor(pool, f.preparer, (c) =>
        c.query(
          `INSERT INTO commitment (fund_id, investor_entity_id, amount_cents, close_date, status, prepared_by, approved_by)
           SELECT fund_id, investor_entity_id, 100, close_date, 'active', $1, $1 FROM commitment WHERE id = $2`,
          [f.preparer, f.commitments.A],
        ),
      ),
    ).rejects.toThrow(/need an approved change request/);
  });
});

describe('append-only ledger', () => {
  it('refuses to edit or delete a posted journal line', async () => {
    const id = await callJournal(1_000n);
    await expect(
      withActor(pool, f.preparer, (c) => c.query('UPDATE journal_line SET amount_cents = 2000 WHERE journal_id = $1', [id])),
    ).rejects.toThrow(/append-only/);
    await expect(
      withActor(pool, f.preparer, (c) => c.query('DELETE FROM journal_line WHERE journal_id = $1', [id])),
    ).rejects.toThrow(/append-only/);
    await expect(
      withActor(pool, f.preparer, (c) => c.query("UPDATE journal SET description = 'changed' WHERE id = $1", [id])),
    ).rejects.toThrow(/append-only/);
  });

  it('corrects by reversal, which needs a reason and can happen only once', async () => {
    const original = await callJournal(5_000n);
    const reverse = (reason?: string) =>
      callJournal(0n, {
        sourceType: 'reversal',
        reversesJournalId: original,
        ...(reason === undefined ? {} : { reason }),
        lines: [
          { accountId: lp().accounts.call_receivable!, amountCents: -5_000n },
          { accountId: lp().accounts.contributed_capital!, amountCents: 5_000n, positionId: posA },
        ],
      });
    await expect(reverse()).rejects.toThrow(/journal_reversal_has_reason/);
    await reverse('Called in error');
    await expect(reverse('Second attempt')).rejects.toThrow(/journal_reversed_once/);
  });
});

describe('periods', () => {
  it('refuses a journal dated outside its period', async () => {
    await expect(callJournal(100n, { date: '2027-01-01' })).rejects.toThrow(/outside its period/);
  });

  it('allows only quarter-end journals while closing, and nothing once locked', async () => {
    const g = await createTestFund(pool, [{ investor: 'Z', amountCents: 100_000n }]);
    const v = g.vehicles.TB;
    const post = (sourceType: string) =>
      postJournal(pool, {
        actor: g.preparer, vehicleId: v.id, periodId: v.periodId, date: '2026-12-31',
        preparedBy: g.preparer, approvedBy: g.approver, sourceType,
        lines: [
          { accountId: v.accounts.other_receivables!, amountCents: 100n },
          { accountId: v.accounts.cash!, amountCents: -100n },
        ],
      });

    await withActor(pool, g.preparer, (c) => c.query("UPDATE period SET status = 'closing' WHERE id = $1", [v.periodId]));
    await expect(post('manual')).rejects.toThrow(/period is closing/);
    await post('quarter_end');

    // Locking directly is refused: only an approved close whose checks pass can lock.
    await expect(withActor(pool, g.preparer, (c) =>
      c.query("UPDATE period SET status = 'locked', locked_by = $2, locked_at = now() WHERE id = $1", [v.periodId, g.approver]),
    )).rejects.toThrow(/only be locked by an approved quarter-end close/);
    await closePeriod(g, v.periodId, -100n);
    await expect(post('quarter_end')).rejects.toThrow(/is locked/);
  });

  it('reopening a locked period needs a requester, a different approver and a reason', async () => {
    const g = await createTestFund(pool);
    const pid = g.vehicles.LP.periodId;
    await withActor(pool, g.preparer, (c) => c.query("UPDATE period SET status = 'closing' WHERE id = $1", [pid]));
    await closePeriod(g, pid, 0n);

    const reopen = (requester: string | null, approver: string | null, reason: string | null) =>
      withActor(pool, g.preparer, (c) =>
        c.query(
          `UPDATE period SET status = 'open', reopen_requested_by = $2, reopen_approved_by = $3, reopen_reason = $4
           WHERE id = $1`, [pid, requester, approver, reason]));

    await expect(reopen(g.preparer, null, 'Late invoice')).rejects.toThrow(/different approver/);
    await expect(reopen(g.preparer, g.preparer, 'Late invoice')).rejects.toThrow(/different approver/);
    await expect(reopen(g.preparer, g.approver, ' ')).rejects.toThrow(/reason/);
    await reopen(g.preparer, g.approver, 'Late invoice from auditor');
  });
});

describe('capital accounts and vehicles', () => {
  it('refuses a position line in another vehicle\'s journal', async () => {
    await expect(
      callJournal(0n, {
        vehicleId: f.vehicles.TA.id,
        periodId: f.vehicles.TA.periodId,
        lines: [
          { accountId: f.vehicles.TA.accounts.call_receivable!, amountCents: 100n },
          { accountId: f.vehicles.TA.accounts.contributed_capital!, amountCents: -100n, positionId: posA },
        ],
      }),
    ).rejects.toThrow(/position belongs to a different vehicle/);
  });

  it('refuses an account from another vehicle', async () => {
    await expect(
      callJournal(0n, {
        lines: [
          { accountId: f.vehicles.TA.accounts.cash!, amountCents: 100n },
          { accountId: lp().accounts.cash!, amountCents: -100n },
        ],
      }),
    ).rejects.toThrow(/belongs to a different vehicle/);
  });

  it('refuses a position joining a commitment to another fund\'s vehicle', async () => {
    const g = await createTestFund(pool);
    await expect(createPosition(pool, f.preparer, f.commitments.A!, g.vehicles.LP.id)).rejects.toThrow(/different funds/);
  });
});

describe('audit trail', () => {
  it('refuses any change that does not name who made it', async () => {
    await expect(
      pool.query('INSERT INTO position (commitment_id, vehicle_id) VALUES ($1, $2)', [f.commitments.A, f.vehicles.TB.id]),
    ).rejects.toThrow(/No actor set/);
  });

  it('records who changed what, and the audit log itself cannot be altered', async () => {
    const id = await callJournal(2_500n);
    const { rows } = await pool.query(
      "SELECT actor_id, action FROM audit_event WHERE table_name = 'journal' AND row_id = $1", [id]);
    expect(rows).toEqual([{ actor_id: f.preparer, action: 'insert' }]);
    await expect(pool.query('DELETE FROM audit_event')).rejects.toThrow(/append-only/);
  });
});
