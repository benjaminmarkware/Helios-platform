import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { formatAud, type Cents } from '../money.js';
import { LedgerError } from './errors.js';
import { reopenPeriodIn } from './periods.js';
import { insertJournals, reverseJournalIn, validatePosting, type LineProposal } from './post.js';

/**
 * Ledger requests let one person prepare a manual journal, a reversal or a period reopening, and a different
 * person approve it later. Approval runs the normal ledger functions in one transaction with the request
 * update, so either the posting and the approval both happen or neither does.
 */

export interface ManualJournalInput {
  vehicleId: string;
  date: string;
  description: string;
  lines: LineProposal[];
}

type Payload =
  | { kind: 'post_journal'; date: string; description: string; lines: Array<{ accountId: string; amountCents: string; positionId?: string; memo?: string }> }
  | { kind: 'reverse_journal'; journalId: string; reason: string; date?: string }
  | { kind: 'reopen_period'; periodId: string; reason: string };

async function insertRequest(pool: pg.Pool, actor: string, vehicleId: string, summary: string, payload: Payload): Promise<string> {
  return withActor(pool, actor, async (c) => (await c.query<{ id: string }>(
    `INSERT INTO ledger_request (kind, vehicle_id, summary, payload, prepared_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [payload.kind, vehicleId, summary, JSON.stringify(payload), actor])).rows[0]!.id);
}

/** Prepares a manual journal. It is checked now (balances, at least two lines) and again when approved. */
export async function requestJournal(pool: pg.Pool, args: { actor: string; journal: ManualJournalInput }): Promise<string> {
  return logRefusals(pool, args.actor, 'requestJournal', async () => {
    const j = args.journal;
    // Same checks as posting, with a placeholder approver: the real approver is checked at approval.
    validatePosting({ actor: args.actor, preparedBy: args.actor, approvedBy: '(pending)',
      journals: [{ ...j, sourceType: 'manual' }] });
    const debits = j.lines.filter((l) => l.amountCents > 0n).reduce((s, l) => s + l.amountCents, 0n);
    return insertRequest(pool, args.actor, j.vehicleId, `Manual journal ${j.date}: ${j.description} (${formatAud(debits)})`, {
      kind: 'post_journal', date: j.date, description: j.description,
      lines: j.lines.map((l) => ({ accountId: l.accountId, amountCents: l.amountCents.toString(),
        ...(l.positionId ? { positionId: l.positionId } : {}), ...(l.memo ? { memo: l.memo } : {}) })),
    });
  });
}

export async function requestReversal(
  pool: pg.Pool, args: { actor: string; journalId: string; reason: string; date?: string },
): Promise<string> {
  return logRefusals(pool, args.actor, 'requestReversal', async () => {
    if (!args.reason.trim()) throw new LedgerError('reason_required', 'A reversal needs a reason.');
    const j = (await pool.query<{ vehicle_id: string; description: string }>(
      'SELECT vehicle_id, description FROM journal WHERE id = $1', [args.journalId])).rows[0];
    if (!j) throw new LedgerError('not_found', 'Journal not found.');
    return insertRequest(pool, args.actor, j.vehicle_id, `Reverse journal: ${j.description} — ${args.reason}`, {
      kind: 'reverse_journal', journalId: args.journalId, reason: args.reason, ...(args.date ? { date: args.date } : {}),
    });
  });
}

export async function requestReopen(pool: pg.Pool, args: { actor: string; periodId: string; reason: string }): Promise<string> {
  return logRefusals(pool, args.actor, 'requestReopen', async () => {
    if (!args.reason.trim()) throw new LedgerError('reason_required', 'Reopening a locked period needs a reason.');
    const p = (await pool.query<{ vehicle_id: string; status: string; end_date: string }>(
      "SELECT vehicle_id, status, to_char(end_date, 'DD/MM/YYYY') AS end_date FROM period WHERE id = $1", [args.periodId])).rows[0];
    if (!p) throw new LedgerError('not_found', 'Period not found.');
    if (p.status !== 'locked') throw new LedgerError('invalid_state', `Only a locked period can be reopened (it is ${p.status}).`);
    return insertRequest(pool, args.actor, p.vehicle_id, `Reopen period ending ${p.end_date} — ${args.reason}`, {
      kind: 'reopen_period', periodId: args.periodId, reason: args.reason,
    });
  });
}

/** Approves a request as `actor` (who must not be the preparer) and carries it out, all in one transaction. */
export async function approveLedgerRequest(
  pool: pg.Pool, args: { actor: string; requestId: string },
): Promise<{ journalId: string | null }> {
  return logRefusals(pool, args.actor, 'approveLedgerRequest', async () => {
    return withActor(pool, args.actor, async (c) => {
      const r = (await c.query<{ vehicle_id: string; payload: Payload; status: string; prepared_by: string }>(
        'SELECT vehicle_id, payload, status, prepared_by FROM ledger_request WHERE id = $1 FOR UPDATE', [args.requestId])).rows[0];
      if (!r) throw new LedgerError('not_found', 'Request not found.');
      if (r.status !== 'requested') throw new LedgerError('invalid_state', `This request has already been ${r.status}.`);
      if (r.prepared_by === args.actor) throw new LedgerError('maker_checker', 'You prepared this request; someone else must approve it.');
      const p = r.payload;
      let journalId: string | null = null;
      if (p.kind === 'post_journal') {
        [journalId] = await insertJournals(c, {
          actor: args.actor, preparedBy: r.prepared_by, approvedBy: args.actor,
          journals: [{
            vehicleId: r.vehicle_id, date: p.date, description: p.description, sourceType: 'manual', sourceId: args.requestId,
            lines: p.lines.map((l) => ({ accountId: l.accountId, amountCents: BigInt(l.amountCents) as Cents,
              ...(l.positionId ? { positionId: l.positionId } : {}), ...(l.memo ? { memo: l.memo } : {}) })),
          }],
        }) as [string];
      } else if (p.kind === 'reverse_journal') {
        journalId = await reverseJournalIn(c, { actor: args.actor, journalId: p.journalId, reason: p.reason,
          preparedBy: r.prepared_by, approvedBy: args.actor, ...(p.date ? { date: p.date } : {}) });
      } else {
        await reopenPeriodIn(c, { periodId: p.periodId, reason: p.reason, requestedBy: r.prepared_by, approvedBy: args.actor });
      }
      await c.query(
        "UPDATE ledger_request SET status = 'approved', decided_by = $2, decided_at = now(), result_journal_id = $3 WHERE id = $1",
        [args.requestId, args.actor, journalId]);
      return { journalId };
    });
  });
}

export async function rejectLedgerRequest(pool: pg.Pool, args: { actor: string; requestId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectLedgerRequest', async () => {
    if (!args.reason.trim()) throw new LedgerError('reason_required', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      const r = (await c.query<{ status: string; prepared_by: string }>(
        'SELECT status, prepared_by FROM ledger_request WHERE id = $1 FOR UPDATE', [args.requestId])).rows[0];
      if (!r) throw new LedgerError('not_found', 'Request not found.');
      if (r.status !== 'requested') throw new LedgerError('invalid_state', `This request has already been ${r.status}.`);
      if (r.prepared_by === args.actor) throw new LedgerError('maker_checker', 'You prepared this request; someone else must decide it.');
      await c.query(
        "UPDATE ledger_request SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.requestId, args.actor, args.reason]);
    });
  });
}
