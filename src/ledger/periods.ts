import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { LedgerError } from './errors.js';

async function statusOf(client: pg.PoolClient, periodId: string): Promise<string> {
  const { rows } = await client.query<{ status: string }>('SELECT status FROM period WHERE id = $1 FOR UPDATE', [periodId]);
  if (!rows[0]) throw new LedgerError('not_found', 'Period not found.');
  return rows[0].status;
}

export async function createPeriod(
  pool: pg.Pool,
  args: { actor: string; vehicleId: string; startDate: string; endDate: string },
): Promise<string> {
  return logRefusals(pool, args.actor, 'createPeriod', async () => {
    return withActor(pool, args.actor, async (c) =>
      (await c.query<{ id: string }>(
        'INSERT INTO period (vehicle_id, start_date, end_date) VALUES ($1, $2, $3) RETURNING id',
        [args.vehicleId, args.startDate, args.endDate],
      )).rows[0]!.id);
  });
}

/** Moves an open period to 'closing': from now on only quarter-end journals may post into it. */
export async function startClosing(pool: pg.Pool, args: { actor: string; periodId: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'startClosing', async () => {
    await withActor(pool, args.actor, async (c) => {
      const st = await statusOf(c, args.periodId);
      if (st !== 'open') throw new LedgerError('invalid_state', `Only an open period can start closing (it is ${st}).`);
      await c.query("UPDATE period SET status = 'closing' WHERE id = $1", [args.periodId]);
    });
  });
}

// Locking is done ONLY by an approved quarter-end close whose checks all pass: see src/close/quarter-end.ts.
// The database refuses any other lock.

/** Reopens a locked period. Needs a requester, a different approver and a reason; all recorded. */
export async function reopenPeriod(
  pool: pg.Pool,
  args: { actor: string; periodId: string; requestedBy: string; approvedBy: string; reason: string },
): Promise<void> {
  return logRefusals(pool, args.actor, 'reopenPeriod', async () => {
    await withActor(pool, args.actor, (c) => reopenPeriodIn(c, args));
  });
}

/** Same as reopenPeriod, inside a transaction the caller already holds. */
export async function reopenPeriodIn(
  c: pg.PoolClient,
  args: { periodId: string; requestedBy: string; approvedBy: string; reason: string },
): Promise<void> {
  if (args.requestedBy === args.approvedBy) {
    throw new LedgerError('maker_checker', 'Reopening a locked period needs an approver other than the requester.');
  }
  if (!args.reason.trim()) throw new LedgerError('reason_required', 'Reopening a locked period needs a reason.');
  const st = await statusOf(c, args.periodId);
  if (st !== 'locked') throw new LedgerError('invalid_state', `Only a locked period can be reopened (it is ${st}).`);
  await c.query(
    `UPDATE period SET status = 'open', reopen_requested_by = $2, reopen_approved_by = $3, reopen_reason = $4
     WHERE id = $1`, [args.periodId, args.requestedBy, args.approvedBy, args.reason]);
}
