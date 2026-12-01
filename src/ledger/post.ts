import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { LedgerError } from './errors.js';

export type SourceType =
  | 'equalisation'
  | 'management_fee'
  | 'capital_call'
  | 'distribution'
  | 'cash_receipt'
  | 'payment'
  | 'valuation'
  | 'quarter_end'
  | 'manual'
  | 'reversal';

export interface LineProposal {
  accountId: string;
  /** Debit positive, credit negative, in cents. */
  amountCents: Cents;
  positionId?: string;
  memo?: string;
}

export interface JournalProposal {
  vehicleId: string;
  /** ISO date, YYYY-MM-DD. The journal posts into the vehicle's period containing this date. */
  date: string;
  description: string;
  sourceType: SourceType;
  sourceId?: string;
  reversesJournalId?: string;
  reason?: string;
  lines: LineProposal[];
}

export interface PostingRequest {
  /** The signed-in user performing the posting (recorded in the audit log). */
  actor: string;
  preparedBy: string;
  approvedBy: string;
  journals: JournalProposal[];
}

/**
 * Checks a set of journals before anything touches the database, so errors are clear and early.
 * The database enforces the same rules again as a backstop.
 */
export function validatePosting(req: PostingRequest): void {
  if (req.preparedBy === req.approvedBy) {
    throw new LedgerError('maker_checker', 'The approver must be a different person from the preparer.');
  }
  if (req.journals.length === 0) throw new LedgerError('too_few_lines', 'Nothing to post.');
  req.journals.forEach((j, i) => {
    const label = `Journal ${i + 1} (${j.description})`;
    if (j.lines.length < 2) throw new LedgerError('too_few_lines', `${label} needs at least two lines.`);
    if (j.lines.some((l) => l.amountCents === 0n)) throw new LedgerError('zero_line', `${label} has a zero-amount line.`);
    const net = j.lines.reduce((s, l) => s + l.amountCents, 0n);
    if (net !== 0n) {
      throw new LedgerError('unbalanced', `${label} does not balance: debits exceed credits by ${formatAud(net)}.`);
    }
    if (j.sourceType === 'reversal' && !j.reason?.trim()) {
      throw new LedgerError('reason_required', `${label} is a reversal and needs a reason.`);
    }
  });
}

/**
 * Posts one or more journals (possibly across several vehicles) in ONE transaction:
 * either every journal posts, or none does. Returns the new journal ids in the same order.
 */
export async function postJournals(pool: pg.Pool, req: PostingRequest): Promise<string[]> {
  return logRefusals(pool, req.actor, 'postJournals', async () => {
    validatePosting(req);
    return withActor(pool, req.actor, (client) => insertJournals(client, req));
  });
}

/** Same as postJournals, but inside a transaction the caller already holds (used by the engines). */
export async function insertJournals(client: pg.PoolClient, req: PostingRequest): Promise<string[]> {
  validatePosting(req);
  const ids: string[] = [];
  for (const j of req.journals) {
    const period = await client.query<{ id: string; status: string }>(
      `SELECT id, status FROM period WHERE vehicle_id = $1 AND $2::date BETWEEN start_date AND end_date`,
      [j.vehicleId, j.date],
    );
    const p = period.rows[0];
    if (!p) throw new LedgerError('no_open_period', `No accounting period covers ${j.date} for this vehicle.`);
    if (p.status === 'locked') throw new LedgerError('no_open_period', `The period covering ${j.date} is locked.`);

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO journal (vehicle_id, period_id, journal_date, description, source_type, source_id,
                            prepared_by, approved_by, reverses_journal_id, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [j.vehicleId, p.id, j.date, j.description, j.sourceType, j.sourceId ?? null,
        req.preparedBy, req.approvedBy, j.reversesJournalId ?? null, j.reason ?? null],
    );
    const jid = rows[0]!.id;
    for (const l of j.lines) {
      await client.query(
        `INSERT INTO journal_line (journal_id, account_id, position_id, amount_cents, memo)
         VALUES ($1, $2, $3, $4, $5)`,
        [jid, l.accountId, l.positionId ?? null, l.amountCents.toString(), l.memo ?? null],
      );
    }
    ids.push(jid);
  }
  return ids;
}

/**
 * Corrects a posted journal by posting its exact mirror image, linked to the original with a reason.
 * The original is never changed. A journal can be reversed once. `date` defaults to the original date
 * and must fall in an open period (use a date in the current open period if the original's is locked).
 */
export async function reverseJournal(
  pool: pg.Pool,
  args: { actor: string; journalId: string; reason: string; preparedBy: string; approvedBy: string; date?: string },
): Promise<string> {
  return logRefusals(pool, args.actor, 'reverseJournal', async () => {
    return withActor(pool, args.actor, (c) => reverseJournalIn(c, args));
  });
}

/** Same as reverseJournal, inside a transaction the caller already holds. */
export async function reverseJournalIn(
  client: pg.PoolClient,
  args: { actor: string; journalId: string; reason: string; preparedBy: string; approvedBy: string; date?: string },
): Promise<string> {
  if (!args.reason.trim()) throw new LedgerError('reason_required', 'A reversal needs a reason.');
  const head = await client.query<{ vehicle_id: string; journal_date: string; description: string; source_type: string }>(
    `SELECT vehicle_id, to_char(journal_date, 'YYYY-MM-DD') AS journal_date, description, source_type
     FROM journal WHERE id = $1`, [args.journalId]);
  const original = head.rows[0];
  if (!original) throw new LedgerError('not_found', 'Journal not found.');
  if (original.source_type === 'reversal') {
    throw new LedgerError('invalid_state', 'A reversal cannot itself be reversed; post a new correcting journal.');
  }
  const already = await client.query('SELECT 1 FROM journal WHERE reverses_journal_id = $1', [args.journalId]);
  if (already.rowCount) throw new LedgerError('already_reversed', 'This journal has already been reversed.');
  const lines = await client.query<{ account_id: string; position_id: string | null; amount_cents: string }>(
    'SELECT account_id, position_id, amount_cents::text FROM journal_line WHERE journal_id = $1', [args.journalId]);

  const [id] = await insertJournals(client, {
    actor: args.actor,
    preparedBy: args.preparedBy,
    approvedBy: args.approvedBy,
    journals: [{
      vehicleId: original.vehicle_id,
      date: args.date ?? original.journal_date,
      description: `Reversal of: ${original.description}`,
      sourceType: 'reversal',
      reversesJournalId: args.journalId,
      reason: args.reason,
      lines: lines.rows.map((l) => ({
        accountId: l.account_id,
        amountCents: -BigInt(l.amount_cents),
        ...(l.position_id ? { positionId: l.position_id } : {}),
      })),
    }],
  });
  return id!;
}
