import { allocateProRata, type Cents } from '../money.js';

/**
 * Management fee engine — PURE: no database access (docs/SPEC-M2-FEES.md, decided by Ben 30 Nov 2026).
 *
 * - Quarterly in advance, charged on the quarter start (or first close, if later).
 * - During the investment period: total commitments × rate; a whole quarter is a quarter of the annual rate,
 *   a part quarter is pro rata by days ÷ 365. Split across vehicles by INVESTMENT CAPITAL (capital called for
 *   investments less returns of capital); all to the default fee vehicle if nothing has been invested yet.
 * - After the investment period: each vehicle's INVESTED CAPITAL (investments at cost) × rate, same fractions.
 *   If the period ends mid-quarter, the quarter is split by days between the two bases.
 * - Fee offsets reduce each vehicle's fee before GST; any excess carries forward on that vehicle.
 * - GST is 10% of each vehicle's net fee (one tax invoice per vehicle); the RITC is the fund's % of that GST.
 * - Every amount is rounded half-up to the cent; a split's residual goes on the largest share and is flagged.
 */

export interface FeeInputs {
  quarterStart: string;
  quarterEnd: string;
  /** Quarter start, or the fund's first close if that is later. */
  chargeDate: string;
  rateInvestmentPeriodPpm: number;
  ratePostPeriodPpm: number;
  investmentPeriodEnd: string;
  defaultFeeVehicleId: string;
  ritcBp: number;
  /** Commitments in the fund on the charge date. */
  totalCommitmentsCents: Cents;
  vehicles: Array<{
    vehicleId: string;
    code: string;
    /** Capital called for investments less returns of capital, at the end of the day before the charge date. */
    investmentCapitalCents: Cents;
    /** Cost of investments held at the end of the day before the charge date. */
    investedCapitalCents: Cents;
    /** Approved offsets received before the charge date, less offsets already applied. */
    offsetsAvailableCents: Cents;
  }>;
}

export interface FeeSegment {
  basis: 'commitment' | 'invested_capital';
  from: string;
  to: string;
  days: number;
  /** "quarter" (¼ of the annual rate) or "days/365". */
  fraction: 'quarter' | 'days/365';
  ratePpm: number;
}

export interface VehicleFee {
  vehicleId: string;
  code: string;
  investmentCapitalCents: Cents;
  investedCapitalCents: Cents;
  commitmentFeeCents: Cents;
  investedCapitalFeeCents: Cents;
  grossFeeCents: Cents;
  offsetsAvailableCents: Cents;
  offsetAppliedCents: Cents;
  carryForwardCents: Cents;
  netFeeCents: Cents;
  gstCents: Cents;
  ritcCents: Cents;
  nonRecoverableGstCents: Cents;
  owedCents: Cents;
  roundingAdjusted: boolean;
}

export interface FeeProposal {
  inputs: FeeInputs;
  segments: FeeSegment[];
  commitmentFeeTotalCents: Cents;
  /** True when the commitment-basis fee went to the default vehicle because nothing had been invested. */
  usedDefaultVehicle: boolean;
  vehicles: VehicleFee[];
  totals: { grossFeeCents: Cents; offsetAppliedCents: Cents; netFeeCents: Cents; gstCents: Cents; ritcCents: Cents; nonRecoverableGstCents: Cents; owedCents: Cents };
}

export class FeeEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeeEngineError';
  }
}

const DAY = 86_400_000;
const toDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (s: string, n: number) => iso(new Date(toDate(s).getTime() + n * DAY));
const daysIncl = (from: string, to: string) => Math.round((toDate(to).getTime() - toDate(from).getTime()) / DAY) + 1;
/** n / d rounded half-up, for n ≥ 0 and d > 0. */
const halfUp = (n: bigint, d: bigint) => (n * 2n + d) / (2n * d);

/** The fee for a base amount over a segment: base × rate × (¼ or days/365), rounded half-up. */
function feeFor(base: Cents, seg: FeeSegment): Cents {
  const rate = BigInt(seg.ratePpm);
  return seg.fraction === 'quarter' ? halfUp(base * rate, 4n * 1_000_000n) : halfUp(base * rate * BigInt(seg.days), 365n * 1_000_000n);
}

export function proposeFees(inp: FeeInputs): FeeProposal {
  if (inp.chargeDate < inp.quarterStart || inp.chargeDate > inp.quarterEnd) throw new FeeEngineError('The charge date must fall in the quarter.');
  if (!inp.vehicles.some((v) => v.vehicleId === inp.defaultFeeVehicleId)) throw new FeeEngineError('The default fee vehicle is not one of the fund\'s vehicles.');
  if (inp.vehicles.some((v) => v.investmentCapitalCents < 0n || v.investedCapitalCents < 0n || v.offsetsAvailableCents < 0n)) {
    throw new FeeEngineError('Capital and offsets cannot be negative.');
  }

  // Segments: commitment basis up to the investment period end, invested capital after it.
  const segments: FeeSegment[] = [];
  const wholeQuarter = (from: string, to: string) => from === inp.quarterStart && to === inp.quarterEnd;
  const seg = (basis: FeeSegment['basis'], from: string, to: string, ratePpm: number): FeeSegment =>
    ({ basis, from, to, days: daysIncl(from, to), fraction: wholeQuarter(from, to) ? 'quarter' : 'days/365', ratePpm });
  if (inp.chargeDate <= inp.investmentPeriodEnd) {
    const to = inp.quarterEnd < inp.investmentPeriodEnd ? inp.quarterEnd : inp.investmentPeriodEnd;
    segments.push(seg('commitment', inp.chargeDate, to, inp.rateInvestmentPeriodPpm));
  }
  if (inp.quarterEnd > inp.investmentPeriodEnd) {
    const from = inp.chargeDate > inp.investmentPeriodEnd ? inp.chargeDate : addDays(inp.investmentPeriodEnd, 1);
    segments.push(seg('invested_capital', from, inp.quarterEnd, inp.ratePostPeriodPpm));
  }

  // Commitment basis: one fund-level fee, split by investment capital (or all to the default vehicle).
  const commitmentSeg = segments.find((s) => s.basis === 'commitment');
  const commitmentFeeTotal = commitmentSeg ? feeFor(inp.totalCommitmentsCents, commitmentSeg) : 0n;
  const weights = inp.vehicles.map((v) => v.investmentCapitalCents);
  const usedDefaultVehicle = commitmentFeeTotal > 0n && weights.every((w) => w === 0n);
  let commitmentShares: Cents[] = inp.vehicles.map(() => 0n);
  let residualIndex: number | null = null;
  if (commitmentFeeTotal > 0n) {
    if (usedDefaultVehicle) {
      commitmentShares = inp.vehicles.map((v) => (v.vehicleId === inp.defaultFeeVehicleId ? commitmentFeeTotal : 0n));
    } else {
      const split = allocateProRata(commitmentFeeTotal, weights);
      commitmentShares = split.shares;
      residualIndex = split.residual !== 0n ? split.residualIndex : null;
    }
  }

  // Invested capital basis: per vehicle.
  const postSeg = segments.find((s) => s.basis === 'invested_capital');

  const vehicles: VehicleFee[] = inp.vehicles.map((v, i) => {
    const commitmentFee = commitmentShares[i]!;
    const investedFee = postSeg ? feeFor(v.investedCapitalCents, postSeg) : 0n;
    const gross = commitmentFee + investedFee;
    const applied = v.offsetsAvailableCents < gross ? v.offsetsAvailableCents : gross;
    const net = gross - applied;
    const gst = halfUp(net, 10n);
    const ritc = halfUp(gst * BigInt(inp.ritcBp), 10_000n);
    return {
      vehicleId: v.vehicleId, code: v.code, investmentCapitalCents: v.investmentCapitalCents, investedCapitalCents: v.investedCapitalCents,
      commitmentFeeCents: commitmentFee, investedCapitalFeeCents: investedFee, grossFeeCents: gross,
      offsetsAvailableCents: v.offsetsAvailableCents, offsetAppliedCents: applied, carryForwardCents: v.offsetsAvailableCents - applied,
      netFeeCents: net, gstCents: gst, ritcCents: ritc, nonRecoverableGstCents: gst - ritc, owedCents: net + gst,
      roundingAdjusted: residualIndex === i,
    };
  });

  const sum = (k: keyof VehicleFee) => vehicles.reduce((t, v) => t + (v[k] as bigint), 0n);
  const proposal: FeeProposal = {
    inputs: inp, segments, commitmentFeeTotalCents: commitmentFeeTotal, usedDefaultVehicle, vehicles,
    totals: {
      grossFeeCents: sum('grossFeeCents'), offsetAppliedCents: sum('offsetAppliedCents'), netFeeCents: sum('netFeeCents'),
      gstCents: sum('gstCents'), ritcCents: sum('ritcCents'), nonRecoverableGstCents: sum('nonRecoverableGstCents'), owedCents: sum('owedCents'),
    },
  };
  validateFees(proposal);
  return proposal;
}

/** Checks a proposal adds up before anything posts (rule 9: validation runs on the proposal). */
export function validateFees(p: FeeProposal): void {
  const problems: string[] = [];
  const commitmentSplit = p.vehicles.reduce((t, v) => t + v.commitmentFeeCents, 0n);
  if (commitmentSplit !== p.commitmentFeeTotalCents) problems.push('The vehicle split does not add up to the fund fee.');
  for (const v of p.vehicles) {
    if (v.grossFeeCents !== v.commitmentFeeCents + v.investedCapitalFeeCents) problems.push(`${v.code}: gross fee does not add up.`);
    if (v.offsetAppliedCents + v.carryForwardCents !== v.offsetsAvailableCents) problems.push(`${v.code}: offsets applied and carried forward do not add up.`);
    if (v.offsetAppliedCents > v.grossFeeCents) problems.push(`${v.code}: more offset applied than the fee.`);
    if (v.netFeeCents !== v.grossFeeCents - v.offsetAppliedCents) problems.push(`${v.code}: net fee does not add up.`);
    if (v.gstCents !== v.ritcCents + v.nonRecoverableGstCents) problems.push(`${v.code}: GST does not add up.`);
    if (v.owedCents !== v.netFeeCents + v.gstCents) problems.push(`${v.code}: amount owed does not add up.`);
  }
  if (problems.length) throw new FeeEngineError(`The fee calculation does not reconcile:\n- ${problems.join('\n- ')}`);
}
