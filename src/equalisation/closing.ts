import { createHash } from 'node:crypto';
import type pg from 'pg';
import { logRefusals, withActor } from '../db/actor.js';
import {
  HISTORY_ROLES, TRUE_UP_ROLES, proposeEqualisation, type EqualisationInputs, type EqualisationProposal, type HistoryRole, type TrueUpRole,
} from '../engines/equalisation.js';
import { feeTermsAt } from '../fees/terms.js';
import { insertJournals, type LineProposal } from '../ledger/post.js';
import type { Cents } from '../money.js';

/**
 * Equalisation closings (docs/SPEC-M2-EQUALISATION.md). Prepare: gather the ledger and registry as at the catch-up
 * date, run the pure engine, store the calculation and its fingerprint. Approve (a different person): recalculate;
 * it must match exactly; check everyone ends equal; then post one journal per vehicle, all in one transaction.
 */

export class EqualisationError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'maker_checker' | 'invalid_state', message: string) {
    super(message);
    this.name = 'EqualisationError';
  }
}

const auDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
export type Choice = 'keep' | 'return';

/** Commitments that joined after first close and have not been equalised yet. */
export async function awaitingEqualisation(db: pg.Pool | pg.PoolClient, fundId: string) {
  return (await db.query<{ commitment_id: string; legal_name: string; close_date: string; amount: string }>(
    `SELECT a.commitment_id, ie.legal_name, to_char(a.close_date, 'YYYY-MM-DD') AS close_date, a.amount_cents::text AS amount
     FROM v_commitment_awaiting_equalisation a JOIN commitment c ON c.id = a.commitment_id JOIN investor_entity ie ON ie.id = c.investor_entity_id
     WHERE a.fund_id = $1 ORDER BY a.close_date, ie.legal_name`, [fundId])).rows;
}

/** Refuses a capital call while a late closer is waiting to be equalised (it would be called twice). */
export async function assertNoneAwaiting(db: pg.Pool | pg.PoolClient, fundId: string): Promise<void> {
  const w = await awaitingEqualisation(db, fundId);
  if (w.length) {
    throw new EqualisationError('invalid_state',
      `${w.map((x) => `${x.legal_name} (closed ${auDate(x.close_date)})`).join(', ')} ${w.length > 1 ? 'have' : 'has'} not been equalised yet. ` +
      'Prepare and approve the equalisation closing before any further capital call.');
  }
}

function quarterStartOf(iso: string): string {
  const [y, m] = iso.split('-').map(Number) as [number, number];
  return `${y}-${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}-01`;
}
const quarterEndOf = (qs: string) => { const [y, m] = qs.split('-').map(Number) as [number, number]; return new Date(Date.UTC(y, m - 1 + 3, 0)).toISOString().slice(0, 10); };
const nextQuarter = (qs: string) => { const [y, m] = qs.split('-').map(Number) as [number, number]; return new Date(Date.UTC(y, m - 1 + 3, 1)).toISOString().slice(0, 10); };
const daysIncl = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000) + 1;

export async function gatherEqualisationInputs(
  db: pg.Pool | pg.PoolClient, fundId: string, catchUpDate: string, interestRatePpm: number, choices: Record<string, Choice>,
): Promise<EqualisationInputs> {
  const awaiting = await awaitingEqualisation(db, fundId);
  if (!awaiting.length) throw new EqualisationError('invalid', 'No commitments are waiting to be equalised.');
  const lateIds = new Set(awaiting.map((a) => a.commitment_id));
  const tooLate = awaiting.filter((a) => a.close_date > catchUpDate);
  if (tooLate.length) throw new EqualisationError('invalid', `The catch-up date must be on or after each late closer's close date (${tooLate.map((t) => t.legal_name).join(', ')}).`);
  const commitments = (await db.query<{ id: string; legal_name: string; amount: string; close_date: string }>(
    `SELECT c.id, ie.legal_name, c.amount_cents::text AS amount, to_char(c.close_date, 'YYYY-MM-DD') AS close_date
     FROM commitment c JOIN investor_entity ie ON ie.id = c.investor_entity_id WHERE c.fund_id = $1 AND c.status = 'active'
     ORDER BY c.close_date, ie.legal_name, c.id`, [fundId])).rows;
  const firstClose = commitments[0]!.close_date;
  const earlier = commitments.filter((c) => !lateIds.has(c.id)).map((c) => ({ commitmentId: c.id, label: c.legal_name, commitmentCents: BigInt(c.amount) }));

  // Catch-up fee quarters: from the quarter of first close to the quarter the late closer joined, inclusive.
  const termsNow = await feeTermsAt(db, fundId, catchUpDate);
  const late = [];
  for (const a of awaiting) {
    const feeQuarters: EqualisationInputs['late'][number]['feeQuarters'] = [];
    if (termsNow) {
      for (let qs = quarterStartOf(firstClose); qs <= quarterStartOf(a.close_date); qs = nextQuarter(qs)) {
        const from = firstClose > qs ? firstClose : qs;
        const to = quarterEndOf(qs);
        const t = await feeTermsAt(db, fundId, from);
        if (!t) continue;
        if (to > t.investmentPeriodEnd) {
          throw new EqualisationError('invalid', 'A catch-up fee for a quarter after the investment period is not supported; late closings happen during the investment period.');
        }
        feeQuarters.push({ quarterStart: qs, from, to, days: daysIncl(from, to), fraction: from === qs ? 'quarter' : 'days/365', ratePpm: t.rateInvestmentPeriodPpm });
      }
    }
    late.push({ commitmentId: a.commitment_id, label: a.legal_name, commitmentCents: BigInt(a.amount), feeQuarters });
  }

  const vehicles = (await db.query<{ id: string; code: string }>('SELECT id, code FROM vehicle WHERE fund_id = $1 ORDER BY code', [fundId])).rows;
  const missing = vehicles.filter((v) => choices[v.id] !== 'keep' && choices[v.id] !== 'return');
  if (missing.length) throw new EqualisationError('invalid', `Choose keep or return for every vehicle (${missing.map((m) => m.code).join(', ')}).`);
  const roles = [...HISTORY_ROLES, ...TRUE_UP_ROLES];
  const out: EqualisationInputs['vehicles'] = [];
  for (const v of vehicles) {
    const rows = (await db.query<{ commitment_id: string; role: string; cents: string }>(
      `SELECT p.commitment_id, a.role, sum(l.amount_cents)::text AS cents
       FROM journal_line l JOIN journal j ON j.id = l.journal_id JOIN account a ON a.id = l.account_id JOIN position p ON p.id = l.position_id
       WHERE p.vehicle_id = $1 AND a.role = ANY($2) AND j.journal_date <= $3 GROUP BY p.commitment_id, a.role`, [v.id, roles, catchUpDate])).rows;
    const balances = Object.fromEntries(roles.map((r) => [r, {}])) as Record<HistoryRole | TrueUpRole, Record<string, Cents>>;
    for (const r of rows) balances[r.role as HistoryRole][r.commitment_id] = BigInt(r.cents);
    const events = (await db.query<{ kind: 'call' | 'distribution'; amount: string; from: string }>(
      `SELECT CASE fe.event_type WHEN 'capital_call' THEN 'call' ELSE 'distribution' END AS kind, sum(a.amount_cents)::text AS amount,
              to_char(CASE WHEN fe.event_type = 'capital_call' THEN coalesce(fe.due_date, fe.event_date)
                           ELSE coalesce((SELECT max(pb.payment_date) FROM payment_batch pb WHERE pb.fund_event_id = fe.id AND pb.status = 'paid'), fe.event_date) END,
                      'YYYY-MM-DD') AS from
       FROM fund_event fe JOIN event_component ec ON ec.fund_event_id = fe.id JOIN event_component_amount a ON a.component_id = ec.id
       WHERE ec.vehicle_id = $1 AND fe.status = 'posted' AND fe.event_date <= $2 GROUP BY fe.id, fe.event_type, fe.due_date, fe.event_date`, [v.id, catchUpDate])).rows;
    const inv = (await db.query<{ c: string }>(
      `SELECT coalesce(sum(CASE WHEN a.purpose = 'investment' THEN a.amount_cents ELSE -a.amount_cents END), 0)::text AS c
       FROM fund_event fe JOIN event_component ec ON ec.fund_event_id = fe.id JOIN event_component_amount a ON a.component_id = ec.id
       WHERE ec.vehicle_id = $1 AND fe.status = 'posted' AND fe.event_date <= $2
         AND ((fe.event_type = 'capital_call' AND a.purpose = 'investment') OR (fe.event_type = 'distribution' AND a.purpose = 'return_of_capital'))`,
      [v.id, catchUpDate])).rows[0]!.c;
    out.push({ vehicleId: v.id, code: v.code, choice: choices[v.id]!, balances, events: events.map((e) => ({ kind: e.kind, amountCents: BigInt(e.amount), from: e.from })),
      investmentCapitalCents: BigInt(inv) });
  }
  return { catchUpDate, interestRatePpm, earlier, late, vehicles: out, ritcBp: termsNow?.ritcBp ?? 0, defaultFeeVehicleId: termsNow?.defaultFeeVehicleId ?? null };
}

export const proposalJson = (p: EqualisationProposal) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const fingerprint = (p: EqualisationProposal) => createHash('sha256').update(JSON.stringify(proposalJson(p))).digest('hex');

/** Drawn (contributions less recallable returns) per commitment, across all vehicles, after the proposal. */
async function drawnAfter(db: pg.Pool | pg.PoolClient, fundId: string, p: EqualisationProposal) {
  const rows = (await db.query<{ commitment_id: string; drawn: string; amount: string }>(
    `SELECT c.id AS commitment_id, c.amount_cents::text AS amount,
            (-coalesce(sum(l.amount_cents) FILTER (WHERE a.role IN ('contributed_capital', 'distributions_roc_recallable')), 0))::text AS drawn
     FROM commitment c LEFT JOIN position po ON po.commitment_id = c.id LEFT JOIN journal_line l ON l.position_id = po.id
     LEFT JOIN account a ON a.id = l.account_id
     WHERE c.fund_id = $1 AND c.status = 'active' GROUP BY c.id`, [fundId])).rows;
  const drawn = new Map(rows.map((r) => [r.commitment_id, { drawn: BigInt(r.drawn), commitment: BigInt(r.amount) }]));
  for (const v of p.vehicles) for (const l of v.lines) {
    if (l.commitmentId && (l.role === 'contributed_capital' || l.role === 'distributions_roc_recallable')) drawn.get(l.commitmentId)!.drawn -= l.amountCents;
  }
  return drawn;
}

/** After the closing, every commitment must have drawn the same share of commitment (within rounding). */
async function checkEqualDrawn(db: pg.Pool | pg.PoolClient, fundId: string, p: EqualisationProposal) {
  const d = await drawnAfter(db, fundId, p);
  const totDrawn = [...d.values()].reduce((t, x) => t + x.drawn, 0n);
  const totCommit = [...d.values()].reduce((t, x) => t + x.commitment, 0n);
  const tolerance = BigInt(p.vehicles.length * 8);
  const off = [...d.entries()].filter(([, x]) => {
    const exp = (totDrawn * x.commitment * 2n + totCommit) / (2n * totCommit);
    const diff = x.drawn - exp;
    return (diff < 0n ? -diff : diff) > tolerance;
  });
  if (off.length) throw new EqualisationError('invalid_state', 'The closing would not leave every investor with the same share of commitment drawn. Nothing has been posted.');
  return d;
}

export async function previewClosing(db: pg.Pool | pg.PoolClient, fundId: string, catchUpDate: string, interestRatePpm: number, choices: Record<string, Choice>) {
  const p = proposeEqualisation(await gatherEqualisationInputs(db, fundId, catchUpDate, interestRatePpm, choices));
  await checkEqualDrawn(db, fundId, p);
  return p;
}

export async function prepareClosing(pool: pg.Pool, args: {
  actor: string; fundId: string; catchUpDate: string; interestRatePpm: number; choices: Record<string, Choice>;
}): Promise<string> {
  return withActor(pool, args.actor, async (c) => {
    const open = (await c.query("SELECT 1 FROM equalisation_closing WHERE fund_id = $1 AND status = 'prepared'", [args.fundId])).rowCount;
    if (open) throw new EqualisationError('invalid_state', 'A closing for this fund is already awaiting approval. Approve or reject it first.');
    const p = proposeEqualisation(await gatherEqualisationInputs(c, args.fundId, args.catchUpDate, args.interestRatePpm, args.choices));
    await checkEqualDrawn(c, args.fundId, p);
    return (await c.query<{ id: string }>(
      `INSERT INTO equalisation_closing (fund_id, catch_up_date, interest_rate_ppm, gp_choice, proposal, fingerprint, prepared_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [args.fundId, args.catchUpDate, args.interestRatePpm, JSON.stringify(args.choices), JSON.stringify(proposalJson(p)), fingerprint(p), args.actor])).rows[0]!.id;
  }, 'prepareClosing');
}

async function lockPrepared(c: pg.PoolClient, closingId: string, actor: string) {
  const r = (await c.query<{ fund_id: string; catch_up_date: string; interest_rate_ppm: number; gp_choice: Record<string, Choice>; fingerprint: string; status: string; prepared_by: string }>(
    `SELECT fund_id, to_char(catch_up_date, 'YYYY-MM-DD') AS catch_up_date, interest_rate_ppm, gp_choice, fingerprint, status, prepared_by
     FROM equalisation_closing WHERE id = $1 FOR UPDATE`, [closingId])).rows[0];
  if (!r) throw new EqualisationError('not_found', 'Closing not found.');
  if (r.status !== 'prepared') throw new EqualisationError('invalid_state', `This closing has already been ${r.status}.`);
  if (r.prepared_by === actor) throw new EqualisationError('maker_checker', 'You prepared this closing, so someone else must approve or reject it.');
  return r;
}

export async function approveClosing(pool: pg.Pool, args: { actor: string; closingId: string }): Promise<{ journalIds: string[]; proposal: EqualisationProposal }> {
  return withActor(pool, args.actor, async (c) => {
    const r = await lockPrepared(c, args.closingId, args.actor);
    const p = proposeEqualisation(await gatherEqualisationInputs(c, r.fund_id, r.catch_up_date, r.interest_rate_ppm, r.gp_choice));
    if (fingerprint(p) !== r.fingerprint) {
      throw new EqualisationError('invalid_state', 'The figures have changed since this closing was prepared. Reject it and prepare it again.');
    }
    await checkEqualDrawn(c, r.fund_id, p);
    const accounts = new Map((await c.query<{ vehicle_id: string; role: string; id: string }>(
      'SELECT a.vehicle_id, a.role, a.id FROM account a JOIN vehicle v ON v.id = a.vehicle_id WHERE v.fund_id = $1', [r.fund_id])).rows
      .map((a) => [`${a.vehicle_id}:${a.role}`, a.id]));
    const positions = new Map((await c.query<{ id: string; commitment_id: string; vehicle_id: string }>(
      'SELECT po.id, po.commitment_id, po.vehicle_id FROM position po JOIN vehicle v ON v.id = po.vehicle_id WHERE v.fund_id = $1', [r.fund_id])).rows
      .map((x) => [`${x.commitment_id}:${x.vehicle_id}`, x.id]));
    const position = async (commitmentId: string, vehicleId: string) => {
      const key = `${commitmentId}:${vehicleId}`;
      if (!positions.has(key)) {
        positions.set(key, (await c.query<{ id: string }>('INSERT INTO position (commitment_id, vehicle_id) VALUES ($1, $2) RETURNING id', [commitmentId, vehicleId])).rows[0]!.id);
      }
      return positions.get(key)!;
    };
    const journals = [];
    for (const v of p.vehicles.filter((x) => x.lines.length)) {
      const lines: LineProposal[] = [];
      for (const l of v.lines) {
        const accountId = accounts.get(`${v.vehicleId}:${l.role}`);
        if (!accountId) throw new EqualisationError('invalid_state', `${v.code} has no ${l.role.replace(/_/g, ' ')} account yet. Approve "Add missing standard accounts" for this fund in the registry first.`);
        lines.push({ accountId, amountCents: l.amountCents, ...(l.commitmentId ? { positionId: await position(l.commitmentId, v.vehicleId) } : {}) });
      }
      journals.push({ vehicleId: v.vehicleId, date: r.catch_up_date, sourceType: 'equalisation' as const, sourceId: args.closingId,
        description: `Equalisation closing (catch-up ${auDate(r.catch_up_date)}, ${v.choice === 'return' ? 'returned to earlier investors' : 'kept by the fund'})`, lines });
    }
    const journalIds = journals.length ? await insertJournals(c, { actor: args.actor, preparedBy: (await c.query<{ prepared_by: string }>(
      'SELECT prepared_by FROM equalisation_closing WHERE id = $1', [args.closingId])).rows[0]!.prepared_by, approvedBy: args.actor, journals }) : [];
    for (const l of p.inputs.late) {
      await c.query('INSERT INTO equalisation_closing_commitment (closing_id, commitment_id) VALUES ($1, $2)', [args.closingId, l.commitmentId]);
    }
    await c.query("UPDATE equalisation_closing SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1", [args.closingId, args.actor]);
    return { journalIds, proposal: p };
  }, 'approveClosing');
}

export async function rejectClosing(pool: pg.Pool, args: { actor: string; closingId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectClosing', async () => {
    if (!args.reason.trim()) throw new EqualisationError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      await lockPrepared(c, args.closingId, args.actor);
      await c.query("UPDATE equalisation_closing SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.closingId, args.actor, args.reason.trim()]);
    });
  });
}
