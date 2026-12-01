import { createHash } from 'node:crypto';
import type pg from 'pg';
import { logRefusals, withActor } from '../db/actor.js';
import { insertJournals } from '../ledger/post.js';
import type { Cents } from '../money.js';
import { FeeError } from './terms.js';

/**
 * Paying the manager (docs/SPEC-M2-FEES.md). A payment covers one or more approved fee runs; each vehicle pays,
 * from its own cash, what that fee run says it owes — less anything already paid to the manager for the same
 * quarter and vehicle under a fee run that was later reversed. Approved by a second person exactly as reviewed,
 * to the manager's verified bank account, which is recorded.
 */

export interface DueItem {
  feeRunId: string;
  quarterStart: string;
  vehicleId: string;
  code: string;
  owedCents: Cents;
  alreadyPaidCents: Cents;
  dueCents: Cents;
  inPendingPayment: boolean;
  cashAtBankCents: Cents;
  cashShort: boolean;
}

async function dueItems(db: pg.Pool | pg.PoolClient, fundId: string, feeRunIds: string[], paymentDate: string): Promise<DueItem[]> {
  const rows = (await db.query<{ fee_run_id: string; quarter_start: string; vehicle_id: string; code: string; owed: string; paid: string; pending: boolean; cash: string }>(
    `SELECT rv.fee_run_id, to_char(r.quarter_start, 'YYYY-MM-DD') AS quarter_start, rv.vehicle_id, v.code, rv.owed_cents::text AS owed,
       (SELECT coalesce(sum(i.amount_cents), 0) FROM manager_payment_item i JOIN manager_payment mp ON mp.id = i.manager_payment_id
          JOIN fee_run r2 ON r2.id = i.fee_run_id
          WHERE mp.status = 'paid' AND i.vehicle_id = rv.vehicle_id AND r2.fund_id = r.fund_id AND r2.quarter_start = r.quarter_start)::text AS paid,
       EXISTS (SELECT 1 FROM manager_payment_item i JOIN manager_payment mp ON mp.id = i.manager_payment_id
          WHERE i.fee_run_id = rv.fee_run_id AND i.vehicle_id = rv.vehicle_id AND mp.status = 'requested') AS pending,
       (SELECT coalesce(sum(l.amount_cents), 0) FROM journal_line l JOIN journal j ON j.id = l.journal_id JOIN account a ON a.id = l.account_id
          WHERE a.vehicle_id = rv.vehicle_id AND a.role = 'cash' AND j.journal_date <= $3)::text AS cash
     FROM fee_run_vehicle rv JOIN fee_run r ON r.id = rv.fee_run_id JOIN vehicle v ON v.id = rv.vehicle_id
     WHERE r.fund_id = $1 AND r.id = ANY($2) AND r.status = 'approved' AND rv.owed_cents > 0
     ORDER BY r.quarter_start, v.code`, [fundId, feeRunIds, paymentDate])).rows;
  const usedCash = new Map<string, bigint>();
  return rows.map((r) => {
    const owed = BigInt(r.owed), paid = BigInt(r.paid);
    const due = r.pending ? 0n : owed > paid ? owed - paid : 0n;
    const cash = BigInt(r.cash);
    const used = (usedCash.get(r.vehicle_id) ?? 0n) + due;
    usedCash.set(r.vehicle_id, used);
    return {
      feeRunId: r.fee_run_id, quarterStart: r.quarter_start, vehicleId: r.vehicle_id, code: r.code, owedCents: owed, alreadyPaidCents: paid,
      dueCents: due, inPendingPayment: r.pending, cashAtBankCents: cash, cashShort: used > cash,
    };
  });
}

/** What paying the selected fee runs on a date would pay, vehicle by vehicle, and whether each vehicle has the cash. */
export async function paymentPreview(db: pg.Pool | pg.PoolClient, fundId: string, feeRunIds: string[], paymentDate: string) {
  const items = await dueItems(db, fundId, feeRunIds, paymentDate);
  return { items, totalCents: items.reduce((t, i) => t + i.dueCents, 0n) };
}

/** Approved fee runs of a fund with something still due to the manager. */
export async function feeRunsDue(db: pg.Pool | pg.PoolClient, fundId: string, asAt: string) {
  const ids = (await db.query<{ id: string }>("SELECT id FROM fee_run WHERE fund_id = $1 AND status = 'approved'", [fundId])).rows.map((r) => r.id);
  return (await dueItems(db, fundId, ids, asAt)).filter((i) => i.dueCents > 0n || i.inPendingPayment);
}

/**
 * Amounts the manager owes back to the fund: paid for a quarter and vehicle under fee runs, beyond what the
 * current (unreversed) run for that quarter says is owed. Arises when a paid fee run is reversed.
 */
export async function managerOwesBack(db: pg.Pool | pg.PoolClient, fundId: string): Promise<Array<{ code: string; quarterStart: string; cents: Cents }>> {
  return (await db.query<{ code: string; quarter_start: string; cents: string }>(
    `WITH paid AS (
       SELECT r.quarter_start, i.vehicle_id, sum(i.amount_cents) AS paid
       FROM manager_payment_item i JOIN manager_payment mp ON mp.id = i.manager_payment_id JOIN fee_run r ON r.id = i.fee_run_id
       WHERE mp.status = 'paid' AND r.fund_id = $1 GROUP BY r.quarter_start, i.vehicle_id),
     owed AS (
       SELECT r.quarter_start, rv.vehicle_id, sum(rv.owed_cents) AS owed
       FROM fee_run_vehicle rv JOIN fee_run r ON r.id = rv.fee_run_id WHERE r.fund_id = $1 AND r.status = 'approved' GROUP BY r.quarter_start, rv.vehicle_id)
     SELECT v.code, to_char(p.quarter_start, 'YYYY-MM-DD') AS quarter_start, (p.paid - coalesce(o.owed, 0))::text AS cents
     FROM paid p JOIN vehicle v ON v.id = p.vehicle_id LEFT JOIN owed o ON o.quarter_start = p.quarter_start AND o.vehicle_id = p.vehicle_id
     WHERE p.paid > coalesce(o.owed, 0) ORDER BY p.quarter_start, v.code`, [fundId])).rows
    .map((r) => ({ code: r.code, quarterStart: r.quarter_start, cents: BigInt(r.cents) }));
}

export async function requestManagerPayment(pool: pg.Pool, args: { actor: string; fundId: string; feeRunIds: string[]; paymentDate: string }): Promise<string> {
  return withActor(pool, args.actor, async (c) => {
    const fund = (await c.query<{ manager_id: string | null }>('SELECT manager_id FROM fund WHERE id = $1', [args.fundId])).rows[0];
    if (!fund) throw new FeeError('not_found', 'Fund not found.');
    if (!fund.manager_id) throw new FeeError('invalid', 'This fund has no manager yet. Create the manager and assign it to the fund in the registry first.');
    const valid = (await c.query(
      "SELECT id FROM fee_run WHERE fund_id = $1 AND id = ANY($2) AND status = 'approved' FOR UPDATE", [args.fundId, args.feeRunIds])).rowCount ?? 0;
    if (!args.feeRunIds.length || valid !== new Set(args.feeRunIds).size) throw new FeeError('invalid', 'Choose one or more approved fee runs of this fund.');
    const items = (await dueItems(c, args.fundId, args.feeRunIds, args.paymentDate)).filter((i) => i.dueCents > 0n);
    if (!items.length) throw new FeeError('invalid', 'Nothing is due to the manager for the selected fee runs (already paid, or in a payment awaiting approval).');
    const id = (await c.query<{ id: string }>(
      'INSERT INTO manager_payment (fund_id, manager_id, payment_date, prepared_by) VALUES ($1, $2, $3, $4) RETURNING id',
      [args.fundId, fund.manager_id, args.paymentDate, args.actor])).rows[0]!.id;
    for (const i of items) {
      await c.query('INSERT INTO manager_payment_item (manager_payment_id, fee_run_id, vehicle_id, amount_cents) VALUES ($1, $2, $3, $4)',
        [id, i.feeRunId, i.vehicleId, i.dueCents.toString()]);
    }
    return id;
  }, 'requestManagerPayment');
}

/** Everything an approver is shown for a payment, and a fingerprint of it. */
export async function managerPaymentReview(db: pg.Pool | pg.PoolClient, paymentId: string) {
  const p = (await db.query<{ fund_id: string; manager_id: string; payment_date: string; legal_name: string; bank_account_name: string | null; bsb: string | null;
    bank_account_number: string | null; banking_verified: boolean }>(
    `SELECT mp.fund_id, mp.manager_id, to_char(mp.payment_date, 'YYYY-MM-DD') AS payment_date, m.legal_name, m.bank_account_name, m.bsb,
            m.bank_account_number, m.banking_verified
     FROM manager_payment mp JOIN manager m ON m.id = mp.manager_id WHERE mp.id = $1`, [paymentId])).rows[0];
  if (!p) throw new FeeError('not_found', 'Payment not found.');
  const items = (await db.query<{ fee_run_id: string; quarter_start: string; vehicle_id: string; code: string; amount: string; cash: string }>(
    `SELECT i.fee_run_id, to_char(r.quarter_start, 'YYYY-MM-DD') AS quarter_start, i.vehicle_id, v.code, i.amount_cents::text AS amount,
       (SELECT coalesce(sum(l.amount_cents), 0) FROM journal_line l JOIN journal j ON j.id = l.journal_id JOIN account a ON a.id = l.account_id
          WHERE a.vehicle_id = i.vehicle_id AND a.role = 'cash' AND j.journal_date <= $2)::text AS cash
     FROM manager_payment_item i JOIN fee_run r ON r.id = i.fee_run_id JOIN vehicle v ON v.id = i.vehicle_id
     WHERE i.manager_payment_id = $1 ORDER BY r.quarter_start, v.code`, [paymentId, p.payment_date])).rows;
  const byVehicle = new Map<string, { code: string; amount: bigint; cash: bigint }>();
  for (const i of items) {
    const v = byVehicle.get(i.vehicle_id) ?? { code: i.code, amount: 0n, cash: BigInt(i.cash) };
    v.amount += BigInt(i.amount);
    byVehicle.set(i.vehicle_id, v);
  }
  const manager = { name: p.legal_name, accountName: p.bank_account_name, bsb: p.bsb, accountNumber: p.bank_account_number, verified: p.banking_verified };
  const fingerprint = createHash('sha256').update(JSON.stringify([
    p.manager_id, manager.accountName, manager.bsb, manager.accountNumber, manager.verified, p.payment_date,
    items.map((i) => [i.fee_run_id, i.vehicle_id, i.amount]),
  ])).digest('hex');
  return {
    fundId: p.fund_id, paymentDate: p.payment_date, manager,
    items: items.map((i) => ({ feeRunId: i.fee_run_id, quarterStart: i.quarter_start, vehicleId: i.vehicle_id, code: i.code, amountCents: BigInt(i.amount) })),
    vehicles: [...byVehicle.entries()].map(([vehicleId, v]) => ({ vehicleId, code: v.code, amountCents: v.amount, cashAtBankCents: v.cash, cashShort: v.amount > v.cash })),
    totalCents: items.reduce((t, i) => t + BigInt(i.amount), 0n),
    fingerprint,
  };
}

async function lockRequested(c: pg.PoolClient, paymentId: string, actor: string) {
  const p = (await c.query<{ status: string; prepared_by: string }>('SELECT status, prepared_by FROM manager_payment WHERE id = $1 FOR UPDATE', [paymentId])).rows[0];
  if (!p) throw new FeeError('not_found', 'Payment not found.');
  if (p.status !== 'requested') throw new FeeError('invalid_state', `This payment has already been ${p.status}.`);
  if (p.prepared_by === actor) throw new FeeError('maker_checker', 'You requested this payment, so someone else must approve or reject it.');
  return p;
}

export async function approveManagerPayment(pool: pg.Pool, args: { actor: string; paymentId: string; reviewedFingerprint: string }): Promise<{ journalIds: string[] }> {
  return withActor(pool, args.actor, async (c) => {
    const p = await lockRequested(c, args.paymentId, args.actor);
    const review = await managerPaymentReview(c, args.paymentId);
    if (!review.manager.verified || !review.manager.bsb || !review.manager.accountNumber) {
      throw new FeeError('invalid_state', `Payment refused: the manager's bank details are not verified (${review.manager.name}). Verify them through the registry first.`);
    }
    if (review.fingerprint !== args.reviewedFingerprint) {
      throw new FeeError('invalid_state', 'Payment refused: the amounts or the manager\'s bank details have changed since you reviewed this payment. Review it again before approving.');
    }
    const stillApproved = (await c.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM fee_run WHERE id = ANY($1) AND status <> 'approved'", [review.items.map((i) => i.feeRunId)])).rows[0]!.n;
    if (stillApproved) throw new FeeError('invalid_state', 'Payment refused: a fee run in this payment is no longer approved.');
    const accounts = new Map((await c.query<{ vehicle_id: string; role: string; id: string }>(
      "SELECT vehicle_id, role, id FROM account WHERE vehicle_id = ANY($1) AND role IN ('cash', 'management_fee_payable')",
      [review.vehicles.map((v) => v.vehicleId)])).rows.map((a) => [`${a.vehicle_id}:${a.role}`, a.id]));
    const journalIds = await insertJournals(c, {
      actor: args.actor, preparedBy: p.prepared_by, approvedBy: args.actor,
      journals: review.vehicles.map((v) => ({
        vehicleId: v.vehicleId, date: review.paymentDate, sourceType: 'payment' as const, sourceId: args.paymentId,
        description: `Management fee paid to ${review.manager.name}`,
        lines: [
          { accountId: accounts.get(`${v.vehicleId}:management_fee_payable`)!, amountCents: v.amountCents },
          { accountId: accounts.get(`${v.vehicleId}:cash`)!, amountCents: -v.amountCents, memo: `To BSB ${review.manager.bsb} account ${review.manager.accountNumber}` },
        ],
      })),
    });
    await c.query(
      `UPDATE manager_payment SET status = 'paid', decided_by = $2, decided_at = now(),
         paid_bank_account_name = $3, paid_bsb = $4, paid_bank_account_number = $5 WHERE id = $1`,
      [args.paymentId, args.actor, review.manager.accountName, review.manager.bsb, review.manager.accountNumber]);
    return { journalIds };
  }, 'approveManagerPayment');
}

export async function rejectManagerPayment(pool: pg.Pool, args: { actor: string; paymentId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectManagerPayment', async () => {
    if (!args.reason.trim()) throw new FeeError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      await lockRequested(c, args.paymentId, args.actor);
      await c.query("UPDATE manager_payment SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.paymentId, args.actor, args.reason.trim()]);
      await c.query('UPDATE manager_payment_item SET live = false WHERE manager_payment_id = $1', [args.paymentId]);
    });
  });
}
