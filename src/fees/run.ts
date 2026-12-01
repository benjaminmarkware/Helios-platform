import { createHash } from 'node:crypto';
import type pg from 'pg';
import { logRefusals, withActor } from '../db/actor.js';
import { proposeFees, type FeeInputs, type FeeProposal } from '../engines/fees.js';
import { insertJournals, reverseJournalIn, type LineProposal } from '../ledger/post.js';

import { FeeError, feeTermsAt } from './terms.js';

/**
 * The quarterly management fee run (docs/SPEC-M2-FEES.md).
 * Prepare: gather the inputs, run the pure engine, store the calculation and its fingerprint.
 * Approve (a different person): gather the inputs again; the calculation must match the one prepared exactly,
 * or nothing posts. Then post one journal per vehicle and record what each vehicle was charged.
 */

const auDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/** The quarter (start and end) a quarter-start date opens. */
export function quarterOf(quarterStart: string): { start: string; end: string } {
  const [y, m, d] = quarterStart.split('-').map(Number) as [number, number, number];
  if (d !== 1 || ![1, 4, 7, 10].includes(m)) throw new FeeError('invalid', `${auDate(quarterStart)} is not the first day of a quarter.`);
  const end = new Date(Date.UTC(y, m - 1 + 3, 0));
  return { start: quarterStart, end: end.toISOString().slice(0, 10) };
}

/** Everything the engine needs, read from the ledger and the registry as at the end of the day before the charge date. */
export async function gatherFeeInputs(db: pg.Pool | pg.PoolClient, fundId: string, quarterStart: string): Promise<{ inputs: FeeInputs; feeTermsId: string }> {
  const q = quarterOf(quarterStart);
  const firstClose = (await db.query<{ d: string | null }>(
    "SELECT to_char(min(close_date), 'YYYY-MM-DD') AS d FROM commitment WHERE fund_id = $1 AND status = 'active'", [fundId])).rows[0]!.d;
  if (!firstClose) throw new FeeError('invalid', 'The fund has no active commitments, so there is no fee to charge.');
  if (firstClose > q.end) throw new FeeError('invalid', `The fund's first close (${auDate(firstClose)}) is after this quarter.`);
  const chargeDate = firstClose > q.start ? firstClose : q.start;
  const terms = await feeTermsAt(db, fundId, chargeDate);
  if (!terms) throw new FeeError('invalid', `This fund has no management fee terms in force on ${auDate(chargeDate)}. Set them in the registry first.`);

  const total = (await db.query<{ t: string }>(
    "SELECT coalesce(sum(amount_cents), 0)::text AS t FROM commitment WHERE fund_id = $1 AND status = 'active' AND close_date <= $2",
    [fundId, chargeDate])).rows[0]!.t;

  const vehicles = (await db.query<{ id: string; code: string; investment: string; invested: string; offsets: string; applied: string }>(
    `SELECT v.id, v.code,
       (SELECT coalesce(sum(CASE WHEN a.purpose = 'investment' THEN a.amount_cents ELSE -a.amount_cents END), 0)
          FROM fund_event fe JOIN event_component ec ON ec.fund_event_id = fe.id JOIN event_component_amount a ON a.component_id = ec.id
          WHERE ec.vehicle_id = v.id AND fe.status = 'posted' AND fe.event_date < $2
            AND ((fe.event_type = 'capital_call' AND a.purpose = 'investment') OR (fe.event_type = 'distribution' AND a.purpose = 'return_of_capital'))
       )::text AS investment,
       (SELECT coalesce(sum(l.amount_cents), 0) FROM journal_line l JOIN journal j ON j.id = l.journal_id JOIN account ac ON ac.id = l.account_id
          WHERE ac.vehicle_id = v.id AND ac.role = 'investments_cost' AND j.journal_date < $2)::text AS invested,
       (SELECT coalesce(sum(o.offset_cents), 0) FROM offsettable_fee o
          WHERE o.vehicle_id = v.id AND o.status = 'approved' AND o.received_date < $2)::text AS offsets,
       (SELECT coalesce(sum(rv.offset_applied_cents), 0) FROM fee_run_vehicle rv JOIN fee_run r ON r.id = rv.fee_run_id
          WHERE rv.vehicle_id = v.id AND r.status = 'approved')::text AS applied
     FROM vehicle v WHERE v.fund_id = $1 ORDER BY v.code`, [fundId, chargeDate])).rows;

  const clamp = (x: bigint) => (x < 0n ? 0n : x);
  return {
    feeTermsId: terms.id,
    inputs: {
      quarterStart: q.start, quarterEnd: q.end, chargeDate,
      rateInvestmentPeriodPpm: terms.rateInvestmentPeriodPpm, ratePostPeriodPpm: terms.ratePostPeriodPpm,
      investmentPeriodEnd: terms.investmentPeriodEnd, defaultFeeVehicleId: terms.defaultFeeVehicleId, ritcBp: terms.ritcBp,
      totalCommitmentsCents: BigInt(total),
      vehicles: vehicles.map((v) => ({
        vehicleId: v.id, code: v.code,
        investmentCapitalCents: clamp(BigInt(v.investment)), investedCapitalCents: clamp(BigInt(v.invested)),
        offsetsAvailableCents: clamp(BigInt(v.offsets) - BigInt(v.applied)),
      })),
    },
  };
}

/** The proposal as plain JSON (amounts as strings), exactly as stored and fingerprinted. */
export const proposalJson = (p: FeeProposal) => JSON.parse(JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
const fingerprint = (p: FeeProposal) => createHash('sha256').update(JSON.stringify(proposalJson(p))).digest('hex');

/** Calculates a quarter's fees without saving anything (for a preview). */
export async function previewFeeRun(db: pg.Pool | pg.PoolClient, fundId: string, quarterStart: string): Promise<FeeProposal> {
  return proposeFees((await gatherFeeInputs(db, fundId, quarterStart)).inputs);
}

export async function prepareFeeRun(pool: pg.Pool, args: { actor: string; fundId: string; quarterStart: string }): Promise<string> {
  return withActor(pool, args.actor, async (c) => {
    const live = (await c.query<{ status: string }>(
      "SELECT status FROM fee_run WHERE fund_id = $1 AND quarter_start = $2 AND status IN ('prepared', 'approved')", [args.fundId, args.quarterStart])).rows[0];
    if (live) throw new FeeError('invalid_state', `A fee run for the quarter starting ${auDate(args.quarterStart)} has already been ${live.status}.`);
    const later = (await c.query<{ q: string }>(
      "SELECT to_char(min(quarter_start), 'YYYY-MM-DD') AS q FROM fee_run WHERE fund_id = $1 AND quarter_start > $2 AND status = 'approved'",
      [args.fundId, args.quarterStart])).rows[0]!.q;
    if (later) throw new FeeError('invalid_state', `Fee runs go in order: the quarter starting ${auDate(later)} has already been charged.`);
    const waiting = (await c.query<{ q: string }>(
      "SELECT to_char(min(quarter_start), 'YYYY-MM-DD') AS q FROM fee_run WHERE fund_id = $1 AND quarter_start < $2 AND status = 'prepared'",
      [args.fundId, args.quarterStart])).rows[0]!.q;
    if (waiting) throw new FeeError('invalid_state', `Fee runs go in order: approve or reject the run for the quarter starting ${auDate(waiting)} first.`);
    const { inputs, feeTermsId } = await gatherFeeInputs(c, args.fundId, args.quarterStart);
    const proposal = proposeFees(inputs);
    return (await c.query<{ id: string }>(
      `INSERT INTO fee_run (fund_id, quarter_start, charge_date, fee_terms_id, proposal, fingerprint, prepared_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [args.fundId, args.quarterStart, inputs.chargeDate, feeTermsId, JSON.stringify(proposalJson(proposal)), fingerprint(proposal), args.actor])).rows[0]!.id;
  }, 'prepareFeeRun');
}

async function loadPrepared(c: pg.PoolClient, runId: string, actor: string) {
  const r = (await c.query<{ fund_id: string; quarter_start: string; status: string; prepared_by: string; fingerprint: string; fee_terms_id: string }>(
    "SELECT fund_id, to_char(quarter_start, 'YYYY-MM-DD') AS quarter_start, status, prepared_by, fingerprint, fee_terms_id FROM fee_run WHERE id = $1 FOR UPDATE",
    [runId])).rows[0];
  if (!r) throw new FeeError('not_found', 'Fee run not found.');
  if (r.status !== 'prepared') throw new FeeError('invalid_state', `This fee run has already been ${r.status}.`);
  if (r.prepared_by === actor) throw new FeeError('maker_checker', 'You prepared this fee run, so someone else must approve or reject it.');
  return r;
}

/**
 * Approves a fee run: recalculates from the ledger and registry now, refuses if anything differs from what was
 * prepared, then posts one journal per vehicle and records what each vehicle was charged — all in one transaction.
 */
export async function approveFeeRun(pool: pg.Pool, args: { actor: string; runId: string }): Promise<{ journalIds: string[]; proposal: FeeProposal }> {
  return withActor(pool, args.actor, async (c) => {
    const run = await loadPrepared(c, args.runId, args.actor);
    const { inputs, feeTermsId } = await gatherFeeInputs(c, run.fund_id, run.quarter_start);
    const proposal = proposeFees(inputs);
    if (fingerprint(proposal) !== run.fingerprint || feeTermsId !== run.fee_terms_id) {
      throw new FeeError('invalid_state',
        'The fees have changed since this run was prepared (for example a call, distribution, investment, offset or fee terms change). ' +
        'Reject this run and prepare it again.');
    }
    const accounts = new Map((await c.query<{ vehicle_id: string; role: string; id: string }>(
      `SELECT a.vehicle_id, a.role, a.id FROM account a JOIN vehicle v ON v.id = a.vehicle_id WHERE v.fund_id = $1`, [run.fund_id])).rows
      .map((a) => [`${a.vehicle_id}:${a.role}`, a.id]));
    const acct = (vehicleId: string, code: string, role: string) => {
      const id = accounts.get(`${vehicleId}:${role}`);
      if (!id) throw new FeeError('invalid_state', `${code} has no ${role.replace(/_/g, ' ')} account yet. Approve "Add missing standard accounts" for this fund in the registry first.`);
      return id;
    };
    const charged = proposal.vehicles.filter((v) => v.grossFeeCents > 0n);
    const journals = charged.map((v) => {
      const lines: LineProposal[] = [{ accountId: acct(v.vehicleId, v.code, 'management_fees'), amountCents: v.grossFeeCents, memo: 'Management fee (gross)' }];
      if (v.offsetAppliedCents > 0n) lines.push({ accountId: acct(v.vehicleId, v.code, 'management_fee_offsets'), amountCents: -v.offsetAppliedCents, memo: 'Fee offsets applied' });
      if (v.nonRecoverableGstCents > 0n) lines.push({ accountId: acct(v.vehicleId, v.code, 'non_recoverable_gst'), amountCents: v.nonRecoverableGstCents, memo: 'GST not recoverable' });
      if (v.ritcCents > 0n) lines.push({ accountId: acct(v.vehicleId, v.code, 'gst_receivable'), amountCents: v.ritcCents, memo: 'Reduced input tax credit' });
      if (v.owedCents > 0n) lines.push({ accountId: acct(v.vehicleId, v.code, 'management_fee_payable'), amountCents: -v.owedCents, memo: 'Owed to the manager (net fee + GST)' });
      return {
        vehicleId: v.vehicleId, date: inputs.chargeDate, sourceType: 'management_fee' as const, sourceId: args.runId,
        description: `Management fee, quarter ${auDate(inputs.quarterStart)} to ${auDate(inputs.quarterEnd)}`, lines,
      };
    });
    const journalIds = journals.length
      ? await insertJournals(c, { actor: args.actor, preparedBy: run.prepared_by, approvedBy: args.actor, journals })
      : [];
    const journalFor = new Map(charged.map((v, i) => [v.vehicleId, journalIds[i]!]));
    for (const v of proposal.vehicles) {
      await c.query(
        `INSERT INTO fee_run_vehicle (fee_run_id, vehicle_id, gross_fee_cents, offset_applied_cents, net_fee_cents, gst_cents, ritc_cents,
           non_recoverable_gst_cents, owed_cents, journal_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [args.runId, v.vehicleId, v.grossFeeCents.toString(), v.offsetAppliedCents.toString(), v.netFeeCents.toString(), v.gstCents.toString(),
          v.ritcCents.toString(), v.nonRecoverableGstCents.toString(), v.owedCents.toString(), journalFor.get(v.vehicleId) ?? null]);
    }
    await c.query("UPDATE fee_run SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1", [args.runId, args.actor]);
    return { journalIds, proposal };
  }, 'approveFeeRun');
}

export async function rejectFeeRun(pool: pg.Pool, args: { actor: string; runId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectFeeRun', async () => {
    if (!args.reason.trim()) throw new FeeError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      await loadPrepared(c, args.runId, args.actor);
      await c.query("UPDATE fee_run SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.runId, args.actor, args.reason.trim()]);
    });
  });
}

/** Offsets carried forward per vehicle (approved offsets less those applied by approved runs). */
export async function offsetsCarriedForward(db: pg.Pool | pg.PoolClient, fundId: string): Promise<Array<{ code: string; cents: bigint }>> {
  return (await db.query<{ code: string; c: string }>(
    `SELECT v.code,
       ((SELECT coalesce(sum(offset_cents), 0) FROM offsettable_fee WHERE vehicle_id = v.id AND status = 'approved')
        - (SELECT coalesce(sum(rv.offset_applied_cents), 0) FROM fee_run_vehicle rv JOIN fee_run r ON r.id = rv.fee_run_id
           WHERE rv.vehicle_id = v.id AND r.status = 'approved'))::text AS c
     FROM vehicle v WHERE v.fund_id = $1 ORDER BY v.code`, [fundId])).rows.map((r) => ({ code: r.code, cents: BigInt(r.c) }));
}


// --- Reversing an approved fee run ---------------------------------------------------------------------------

async function checkReversible(c: pg.PoolClient, runId: string) {
  const r = (await c.query<{ fund_id: string; quarter_start: string; status: string }>(
    "SELECT fund_id, to_char(quarter_start, 'YYYY-MM-DD') AS quarter_start, status FROM fee_run WHERE id = $1 FOR UPDATE", [runId])).rows[0];
  if (!r) throw new FeeError('not_found', 'Fee run not found.');
  if (r.status !== 'approved') throw new FeeError('invalid_state', `Only an approved fee run can be reversed (this one is ${r.status}).`);
  const later = (await c.query<{ q: string | null }>(
    "SELECT to_char(min(quarter_start), 'YYYY-MM-DD') AS q FROM fee_run WHERE fund_id = $1 AND quarter_start > $2 AND status IN ('prepared', 'approved')",
    [r.fund_id, r.quarter_start])).rows[0]!.q;
  if (later) throw new FeeError('invalid_state', `Only the latest fee run can be reversed: reverse or reject the run for the quarter starting ${auDate(later)} first.`);
  const pending = (await c.query('SELECT 1 FROM manager_payment_item i JOIN manager_payment mp ON mp.id = i.manager_payment_id WHERE i.fee_run_id = $1 AND mp.status = \'requested\'', [runId])).rowCount;
  if (pending) throw new FeeError('invalid_state', 'This fee run is in a manager payment awaiting approval. Approve or reject that payment first.');
  return r;
}

/** Asks for an approved fee run to be reversed (the latest only), with a reason. A second person approves. */
export async function requestFeeRunReversal(pool: pg.Pool, args: { actor: string; runId: string; reason: string }): Promise<string> {
  return logRefusals(pool, args.actor, 'requestFeeRunReversal', async () => {
    if (!args.reason.trim()) throw new FeeError('invalid', 'A reversal needs a reason.');
    return withActor(pool, args.actor, async (c) => {
      await checkReversible(c, args.runId);
      const live = (await c.query("SELECT 1 FROM fee_run_reversal WHERE fee_run_id = $1 AND status = 'requested'", [args.runId])).rowCount;
      if (live) throw new FeeError('invalid_state', 'A reversal of this fee run is already awaiting approval.');
      return (await c.query<{ id: string }>('INSERT INTO fee_run_reversal (fee_run_id, reason, prepared_by) VALUES ($1, $2, $3) RETURNING id',
        [args.runId, args.reason.trim(), args.actor])).rows[0]!.id;
    });
  });
}

async function lockReversal(c: pg.PoolClient, reversalId: string, actor: string) {
  const r = (await c.query<{ fee_run_id: string; reason: string; status: string; prepared_by: string }>(
    'SELECT fee_run_id, reason, status, prepared_by FROM fee_run_reversal WHERE id = $1 FOR UPDATE', [reversalId])).rows[0];
  if (!r) throw new FeeError('not_found', 'Reversal request not found.');
  if (r.status !== 'requested') throw new FeeError('invalid_state', `This reversal has already been ${r.status}.`);
  if (r.prepared_by === actor) throw new FeeError('maker_checker', 'You requested this reversal, so someone else must approve or reject it.');
  return r;
}

/**
 * Approves a reversal: posts the mirror of every journal the run posted (in one transaction), and marks the run
 * reversed, so its quarter can be run again and the offsets it applied are available again. Anything already paid
 * to the manager for that quarter is netted against the re-run (see managerOwesBack and the payment rules).
 */
export async function approveFeeRunReversal(pool: pg.Pool, args: { actor: string; reversalId: string }): Promise<{ journalIds: string[] }> {
  return withActor(pool, args.actor, async (c) => {
    const rev = await lockReversal(c, args.reversalId, args.actor);
    await checkReversible(c, rev.fee_run_id);
    const journals = (await c.query<{ journal_id: string }>(
      'SELECT journal_id FROM fee_run_vehicle WHERE fee_run_id = $1 AND journal_id IS NOT NULL', [rev.fee_run_id])).rows;
    const journalIds: string[] = [];
    for (const j of journals) {
      journalIds.push(await reverseJournalIn(c, { actor: args.actor, journalId: j.journal_id, reason: `Fee run reversed: ${rev.reason}`,
        preparedBy: rev.prepared_by, approvedBy: args.actor }));
    }
    await c.query("UPDATE fee_run_reversal SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1", [args.reversalId, args.actor]);
    await c.query("UPDATE fee_run SET status = 'reversed' WHERE id = $1", [rev.fee_run_id]);
    return { journalIds };
  }, 'approveFeeRunReversal');
}

export async function rejectFeeRunReversal(pool: pg.Pool, args: { actor: string; reversalId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectFeeRunReversal', async () => {
    if (!args.reason.trim()) throw new FeeError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      await lockReversal(c, args.reversalId, args.actor);
      await c.query("UPDATE fee_run_reversal SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.reversalId, args.actor, args.reason.trim()]);
    });
  });
}
