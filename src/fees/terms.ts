import type pg from 'pg';
import { logRefusals, withActor } from '../db/actor.js';
import { formatAud, type Cents } from '../money.js';

/**
 * Management fee terms and fee offsets (docs/SPEC-M2-FEES.md).
 * Fee terms are registry data (see the set_fee_terms change in src/registry/changes.ts); this module reads them.
 * Offsettable fees are recorded here, prepared by one person and approved by another.
 */

export const FEE_TYPES = ['transaction', 'monitoring', 'director', 'break', 'other'] as const;
export type FeeType = (typeof FEE_TYPES)[number];

export class FeeError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'maker_checker' | 'invalid_state', message: string) {
    super(message);
    this.name = 'FeeError';
  }
}

/** A percentage written as text, to an exact integer: `decimals` places of a percent (4 → ppm, 2 → basis points). */
function parsePercent(text: string, decimals: number, unitsPerPercent: number): number {
  const s = text.trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new FeeError('invalid', `"${text}" is not a valid percentage.`);
  const frac = m[2] ?? '';
  if (frac.replace(/0+$/, '').length > decimals) throw new FeeError('invalid', `"${text}": use at most ${decimals} decimal places.`);
  const value = Number(m[1]) * unitsPerPercent + Number((frac + '0'.repeat(decimals)).slice(0, decimals)) * (unitsPerPercent / 10 ** decimals);
  if (value > 100 * unitsPerPercent) throw new FeeError('invalid', `"${text}": a percentage must be between 0% and 100%.`);
  return value;
}

/** An annual fee rate as text ("2.00", "1.875") to parts per million (2% = 20,000). */
export const parsePpm = (text: string) => parsePercent(text, 4, 10_000);
/** A percentage as text ("75", "87.5") to basis points (75% = 7,500). */
export const parseBp = (text: string) => parsePercent(text, 2, 100);

/** "2.00%" from parts per million; "75%" from basis points. */
export const ppmText = (ppm: number) => `${(ppm / 10_000).toFixed(ppm % 100 ? 4 : 2).replace(/(\.\d\d\d*?)0+$/, '$1')}%`;
export const bpText = (bp: number) => `${bp % 100 ? (bp / 100).toFixed(2) : bp / 100}%`;

export interface FeeTerms {
  id: string;
  effectiveFrom: string;
  rateInvestmentPeriodPpm: number;
  ratePostPeriodPpm: number;
  investmentPeriodEnd: string;
  defaultFeeVehicleId: string;
  ritcBp: number;
  offsetBp: Record<FeeType, number>;
  preparedBy: string;
  approvedBy: string;
}

const TERMS_SQL = `
  SELECT id, to_char(effective_from, 'YYYY-MM-DD') AS effective_from, rate_investment_period_ppm, rate_post_period_ppm,
         to_char(investment_period_end, 'YYYY-MM-DD') AS investment_period_end, default_fee_vehicle_id, ritc_bp,
         offset_transaction_bp, offset_monitoring_bp, offset_director_bp, offset_break_bp, offset_other_bp, prepared_by, approved_by
  FROM fund_fee_terms`;

function toTerms(r: Record<string, string | number>): FeeTerms {
  return {
    id: r.id as string, effectiveFrom: r.effective_from as string,
    rateInvestmentPeriodPpm: Number(r.rate_investment_period_ppm), ratePostPeriodPpm: Number(r.rate_post_period_ppm),
    investmentPeriodEnd: r.investment_period_end as string, defaultFeeVehicleId: r.default_fee_vehicle_id as string,
    ritcBp: Number(r.ritc_bp),
    offsetBp: Object.fromEntries(FEE_TYPES.map((t) => [t, Number(r[`offset_${t}_bp`])])) as Record<FeeType, number>,
    preparedBy: r.prepared_by as string, approvedBy: r.approved_by as string,
  };
}

/** The fee terms in force on a date: the latest terms effective on or before it, or null if none. */
export async function feeTermsAt(db: pg.Pool | pg.PoolClient, fundId: string, date: string): Promise<FeeTerms | null> {
  const r = (await db.query(`${TERMS_SQL} WHERE fund_id = $1 AND effective_from <= $2 ORDER BY effective_from DESC LIMIT 1`, [fundId, date])).rows[0];
  return r ? toTerms(r) : null;
}

/** Every set of fee terms a fund has had, newest first. */
export async function feeTermsHistory(db: pg.Pool | pg.PoolClient, fundId: string): Promise<FeeTerms[]> {
  return (await db.query(`${TERMS_SQL} WHERE fund_id = $1 ORDER BY effective_from DESC`, [fundId])).rows.map(toTerms);
}

const auDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

/**
 * Records a fee the manager (or an affiliate) received from a portfolio company, against the vehicle holding the
 * investment. The offset is fixed now: amount × the fund's percentage for this fee type in force on the date
 * received, rounded half-up to the cent. It waits for a second person to approve it.
 */
export async function recordOffsettableFee(pool: pg.Pool, args: {
  actor: string; fundId: string; vehicleId: string; receivedDate: string; company: string; feeType: FeeType; amountCents: Cents; note?: string;
}): Promise<string> {
  return logRefusals(pool, args.actor, 'recordOffsettableFee', async () => {
    if (args.amountCents <= 0n) throw new FeeError('invalid', `The fee received must be more than ${formatAud(0n)}.`);
    if (!FEE_TYPES.includes(args.feeType)) throw new FeeError('invalid', `Unknown fee type "${args.feeType}".`);
    if (!args.company.trim()) throw new FeeError('invalid', 'Name the portfolio company the fee came from.');
    return withActor(pool, args.actor, async (c) => {
      const terms = await feeTermsAt(c, args.fundId, args.receivedDate);
      if (!terms) throw new FeeError('invalid', `This fund has no management fee terms in force on ${auDate(args.receivedDate)}. Set them in the registry first.`);
      const bp = BigInt(terms.offsetBp[args.feeType]);
      const offset = (args.amountCents * bp * 2n + 10_000n) / 20_000n; // half-up
      return (await c.query<{ id: string }>(
        `INSERT INTO offsettable_fee (fund_id, vehicle_id, received_date, company, fee_type, amount_cents, offset_bp, offset_cents, note, prepared_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [args.fundId, args.vehicleId, args.receivedDate, args.company.trim(), args.feeType, args.amountCents.toString(),
          Number(bp), offset.toString(), args.note?.trim() || null, args.actor])).rows[0]!.id;
    }, 'recordOffsettableFee');
  });
}

async function decide(pool: pg.Pool, actor: string, feeId: string, action: string, update: (c: pg.PoolClient) => Promise<unknown>) {
  return withActor(pool, actor, async (c) => {
    const r = (await c.query<{ status: string; prepared_by: string }>('SELECT status, prepared_by FROM offsettable_fee WHERE id = $1 FOR UPDATE', [feeId])).rows[0];
    if (!r) throw new FeeError('not_found', 'Offsettable fee not found.');
    if (r.status !== 'requested') throw new FeeError('invalid_state', `This offsettable fee has already been ${r.status}.`);
    if (r.prepared_by === actor) throw new FeeError('maker_checker', 'You recorded this fee, so someone else must approve or reject it.');
    await update(c);
  }, action);
}

export async function approveOffsettableFee(pool: pg.Pool, args: { actor: string; feeId: string }): Promise<void> {
  await decide(pool, args.actor, args.feeId, 'approveOffsettableFee', (c) => c.query(
    "UPDATE offsettable_fee SET status = 'approved', decided_by = $2, decided_at = now() WHERE id = $1", [args.feeId, args.actor]));
}

export async function rejectOffsettableFee(pool: pg.Pool, args: { actor: string; feeId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectOffsettableFee', async () => {
    if (!args.reason.trim()) throw new FeeError('invalid', 'A rejection needs a reason.');
    await decide(pool, args.actor, args.feeId, 'rejectOffsettableFee', (c) => c.query(
      "UPDATE offsettable_fee SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
      [args.feeId, args.actor, args.reason.trim()]));
  });
}
