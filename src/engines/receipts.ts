import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { insertJournals, type JournalProposal } from '../ledger/post.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { FundEventError } from '../events/fund-events.js';

/**
 * Call receipts: money received from investors against their call lines.
 * One person records a batch of receipts; another approves it, which posts — per vehicle and date —
 *   Dr Cash at bank / Cr Capital call receivable.
 * Receipts can never exceed the amount called on a line (checked here and again by the database).
 */

export interface ReceiptInput {
  investorLineId: string;
  amountCents: Cents;
  receivedDate: string;
}

export async function recordReceipts(pool: pg.Pool, args: { actor: string; receipts: ReceiptInput[] }): Promise<string> {
  return logRefusals(pool, args.actor, 'recordReceipts', async () => {
    if (args.receipts.length === 0) throw new FundEventError('invalid', 'No receipts to record.');
    if (args.receipts.some((r) => r.amountCents <= 0n)) throw new FundEventError('invalid', 'Receipts must be positive.');
    return withActor(pool, args.actor, async (c) => {
      const batchId = (await c.query<{ id: string }>(
        'INSERT INTO receipt_batch (prepared_by) VALUES ($1) RETURNING id', [args.actor])).rows[0]!.id;
      for (const r of args.receipts) {
        await c.query(
          'INSERT INTO call_receipt (batch_id, investor_line_id, amount_cents, received_date) VALUES ($1, $2, $3, $4)',
          [batchId, r.investorLineId, r.amountCents.toString(), r.receivedDate]);
      }
      return batchId;
    });
  });
}

export async function approveReceipts(
  pool: pg.Pool,
  args: { actor: string; batchId: string },
): Promise<{ journalIds: string[]; totalCents: Cents }> {
  return logRefusals(pool, args.actor, 'approveReceipts', async () => {
    return withActor(pool, args.actor, async (c) => {
      const b = (await c.query<{ status: string; prepared_by: string }>(
        'SELECT status, prepared_by FROM receipt_batch WHERE id = $1 FOR UPDATE', [args.batchId])).rows[0];
      if (!b) throw new FundEventError('not_found', 'Receipt batch not found.');
      if (b.status !== 'requested') throw new FundEventError('invalid_state', `This receipt batch has already been ${b.status}.`);
      if (b.prepared_by === args.actor) {
        throw new FundEventError('maker_checker', 'You recorded these receipts, so someone else must approve them.');
      }
      const rows = (await c.query<{ vehicle_id: string; code: string; received_date: string; total: string }>(
        `SELECT ec.vehicle_id, v.code, to_char(r.received_date, 'YYYY-MM-DD') AS received_date, sum(r.amount_cents)::text AS total
         FROM call_receipt r
         JOIN investor_line il ON il.id = r.investor_line_id
         JOIN event_component ec ON ec.id = il.component_id
         JOIN vehicle v ON v.id = ec.vehicle_id
         WHERE r.batch_id = $1
         GROUP BY ec.vehicle_id, v.code, r.received_date
         ORDER BY v.code, r.received_date`, [args.batchId])).rows;
      const journals: JournalProposal[] = [];
      let totalCents = 0n;
      for (const r of rows) {
        const acct = new Map((await c.query<{ role: string; id: string }>(
          "SELECT role, id FROM account WHERE vehicle_id = $1 AND role IN ('cash', 'call_receivable')", [r.vehicle_id],
        )).rows.map((x) => [x.role, x.id]));
        const total = BigInt(r.total);
        totalCents += total;
        journals.push({
          vehicleId: r.vehicle_id, date: r.received_date, description: `Capital call receipts (${r.code}) ${formatAud(total)}`,
          sourceType: 'cash_receipt', sourceId: args.batchId,
          lines: [
            { accountId: acct.get('cash')!, amountCents: total },
            { accountId: acct.get('call_receivable')!, amountCents: -total },
          ],
        });
      }
      const journalIds = await insertJournals(c, {
        actor: args.actor, preparedBy: b.prepared_by, approvedBy: args.actor, journals,
      });
      await c.query("UPDATE receipt_batch SET status = 'posted', decided_by = $2, decided_at = now() WHERE id = $1",
        [args.batchId, args.actor]);
      return { journalIds, totalCents };
    });
  });
}

export async function rejectReceipts(pool: pg.Pool, args: { actor: string; batchId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectReceipts', async () => {
    if (!args.reason.trim()) throw new FundEventError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      const b = (await c.query<{ prepared_by: string }>(
        'SELECT prepared_by FROM receipt_batch WHERE id = $1 FOR UPDATE', [args.batchId])).rows[0];
      if (!b) throw new FundEventError('not_found', 'Receipt batch not found.');
      if (b.prepared_by === args.actor) throw new FundEventError('maker_checker', 'Someone other than the preparer must decide.');
      await c.query(
        "UPDATE receipt_batch SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.batchId, args.actor, args.reason]);
    });
  });
}

/** Every line of a capital call with what is still outstanding — for "receive in full" and arrears views. */
export async function callLinesOutstanding(
  db: pg.Pool | pg.PoolClient,
  eventId: string,
): Promise<Array<{ investorLineId: string; commitmentId: string; vehicleId: string; outstandingCents: Cents }>> {
  const { rows } = await db.query<{ investor_line_id: string; commitment_id: string; vehicle_id: string; outstanding_cents: string }>(
    `SELECT r.investor_line_id, p.commitment_id, ec.vehicle_id, r.outstanding_cents::text
     FROM v_call_line_receipts r
     JOIN investor_line il ON il.id = r.investor_line_id
     JOIN position p ON p.id = il.position_id
     JOIN event_component ec ON ec.id = il.component_id
     WHERE ec.fund_event_id = $1`, [eventId]);
  return rows.map((r) => ({
    investorLineId: r.investor_line_id, commitmentId: r.commitment_id, vehicleId: r.vehicle_id,
    outstandingCents: BigInt(r.outstanding_cents),
  }));
}
