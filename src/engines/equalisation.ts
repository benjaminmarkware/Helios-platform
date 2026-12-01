import { allocateProRata, type Cents } from '../money.js';

/**
 * Equalisation engine — PURE: no database access (docs/SPEC-M2-EQUALISATION.md, decided by Ben 1 Dec 2026).
 *
 * Per vehicle, the GP chooses:
 *  - KEEP: each late closer takes on its share of the vehicle's history at commitment ÷ commitments BEFORE the
 *    closing; earlier investors are untouched and the fund keeps the cash. Everyone ends at the higher drawn %.
 *  - RETURN ("transfer of history"): each late closer takes on its share at commitment ÷ commitments AFTER the
 *    closing, and exactly that is transferred from the earlier investors (pro rata to their own balances), line by
 *    line: contributions and every kind of distribution. Cash settles the net. Everyone ends at the lower drawn %.
 * "History" = contributed capital, returns of capital (non-recallable and recallable) and income distributions.
 *
 * Then, in every vehicle, a full capital account true-up: every allocated result account is re-shared by
 * commitment across all investors. Equalisation interest (on each late closer's share of each prior call, less
 * each prior distribution, simple, days ÷ 365) goes to earlier investors pro rata to commitment. A catch-up
 * management fee on the late closers' commitments since first close is a fund expense, split like a fee run.
 * Every amount is rounded half-up to the cent; residuals go on the largest share and are flagged.
 */

export const HISTORY_ROLES = ['contributed_capital', 'distributions_roc', 'distributions_roc_recallable', 'distributions_income'] as const;
export type HistoryRole = (typeof HISTORY_ROLES)[number];
export const TRUE_UP_ROLES = ['allocated_income', 'allocated_expenses', 'allocated_realised', 'allocated_unrealised'] as const;
export type TrueUpRole = (typeof TRUE_UP_ROLES)[number];

export interface Investor { commitmentId: string; label: string; commitmentCents: Cents }

export interface EqualisationInputs {
  catchUpDate: string;
  interestRatePpm: number;
  earlier: Investor[];
  late: Array<Investor & {
    /** Catch-up fee quarters for this late closer: each a fee on its commitment at that quarter's rate. */
    feeQuarters: Array<{ quarterStart: string; from: string; to: string; days: number; fraction: 'quarter' | 'days/365'; ratePpm: number }>;
  }>;
  vehicles: Array<{
    vehicleId: string;
    code: string;
    choice: 'keep' | 'return';
    /**
     * Ledger-sign balances per role per commitment (contributed capital is a credit, so negative; distributions are
     * debits, so positive; allocated results either sign). Missing = 0.
     */
    balances: Record<HistoryRole | TrueUpRole, Record<string, Cents>>;
    /** Prior calls and distributions in this vehicle, for interest: positive amounts, with the date interest runs from. */
    events: Array<{ kind: 'call' | 'distribution'; amountCents: Cents; from: string }>;
    /** Capital called for investments less returns of capital (splits the catch-up fee, as a fee run does). */
    investmentCapitalCents: Cents;
  }>;
  ritcBp: number;
  defaultFeeVehicleId: string | null;
}

export interface Line { commitmentId: string | null; role: string; amountCents: Cents }

export interface VehicleEqualisation {
  vehicleId: string;
  code: string;
  choice: 'keep' | 'return';
  /** Per late closer: what it takes on (ledger sign) and the net cash it pays. */
  late: Array<{ commitmentId: string; history: Record<HistoryRole, Cents>; netCashCents: Cents; interestCents: Cents }>;
  /** Per earlier investor (return only): what it gives up (ledger sign, opposite of the late closers') and the net cash it receives. */
  earlier: Array<{ commitmentId: string; history: Record<HistoryRole, Cents>; netCashCents: Cents }>;
  trueUp: Array<{ role: TrueUpRole; commitmentId: string; currentCents: Cents; targetCents: Cents; adjustmentCents: Cents; rounding: boolean }>;
  interestCents: Cents;
  interestToEarlier: Array<{ commitmentId: string; cents: Cents }>;
  catchUpFee: { feeCents: Cents; gstCents: Cents; ritcCents: Cents; nonRecoverableGstCents: Cents; owedCents: Cents };
  /** Every journal line this vehicle will post (balanced). Position lines carry a commitmentId. */
  lines: Line[];
  roundingFlags: string[];
}

export interface EqualisationProposal {
  inputs: EqualisationInputs;
  vehicles: VehicleEqualisation[];
  catchUpFeeTotalCents: Cents;
  totals: { netCashFromLateCents: Cents; netCashToEarlierCents: Cents; interestCents: Cents; catchUpFeeOwedCents: Cents };
}

export class EqualisationEngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EqualisationEngineError';
  }
}

const halfUp = (n: bigint, d: bigint) => {
  const neg = n < 0n;
  const a = neg ? -n : n;
  const q = (a * 2n + d) / (2n * d);
  return neg ? -q : q;
};
const DAY = 86_400_000;
const daysBetween = (from: string, to: string) => Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY));
const zeroHistory = (): Record<HistoryRole, Cents> => ({ contributed_capital: 0n, distributions_roc: 0n, distributions_roc_recallable: 0n, distributions_income: 0n });
/** Net cash a set of history amounts represents, in ledger sign (contributions are credits): cash paid in = −Σ. */
const netCash = (h: Record<HistoryRole, Cents>) => -(h.contributed_capital + h.distributions_roc + h.distributions_roc_recallable + h.distributions_income);

export function proposeEqualisation(inp: EqualisationInputs): EqualisationProposal {
  if (!inp.late.length) throw new EqualisationEngineError('There are no commitments to equalise.');
  if (!inp.earlier.length) throw new EqualisationEngineError('There are no earlier investors to equalise against.');
  const oldTotal = inp.earlier.reduce((t, i) => t + i.commitmentCents, 0n);
  const newTotal = oldTotal + inp.late.reduce((t, i) => t + i.commitmentCents, 0n);
  const all = [...inp.earlier, ...inp.late];

  // Catch-up fee, fund level: each late closer × each quarter's rate × fraction.
  let feeTotal = 0n;
  for (const l of inp.late) {
    for (const q of l.feeQuarters) {
      feeTotal += q.fraction === 'quarter'
        ? halfUp(l.commitmentCents * BigInt(q.ratePpm), 4n * 1_000_000n)
        : halfUp(l.commitmentCents * BigInt(q.ratePpm) * BigInt(q.days), 365n * 1_000_000n);
    }
  }
  const capWeights = inp.vehicles.map((v) => (v.investmentCapitalCents > 0n ? v.investmentCapitalCents : 0n));
  let feeShares: Cents[] = inp.vehicles.map(() => 0n);
  let feeResidualIndex: number | null = null;
  if (feeTotal > 0n) {
    if (capWeights.every((w) => w === 0n)) {
      const d = inp.vehicles.findIndex((v) => v.vehicleId === inp.defaultFeeVehicleId);
      if (d < 0) throw new EqualisationEngineError('A catch-up fee is due but nothing has been invested and there is no default fee vehicle.');
      feeShares[d] = feeTotal;
    } else {
      const s = allocateProRata(feeTotal, capWeights);
      feeShares = s.shares;
      feeResidualIndex = s.residual !== 0n ? s.residualIndex : null;
    }
  }

  const vehicles: VehicleEqualisation[] = inp.vehicles.map((v, vi) => {
    const flags: string[] = [];
    const bal = (role: HistoryRole | TrueUpRole, id: string) => v.balances[role]?.[id] ?? 0n;
    const denom = v.choice === 'keep' ? oldTotal : newTotal;

    // History each late closer takes on: its share of the vehicle's totals (earlier investors' balances).
    const late = inp.late.map((l) => {
      const history = zeroHistory();
      for (const role of HISTORY_ROLES) {
        const total = inp.earlier.reduce((t, e) => t + bal(role, e.commitmentId), 0n);
        history[role] = halfUp(total * l.commitmentCents, denom);
      }
      // Interest: on its share of each prior call from its date, less each prior distribution from its date.
      let interest = 0n;
      for (const e of v.events) {
        const share = halfUp(e.amountCents * l.commitmentCents, denom);
        const i = halfUp(share * BigInt(inp.interestRatePpm) * BigInt(daysBetween(e.from, inp.catchUpDate)), 365n * 1_000_000n);
        interest += e.kind === 'call' ? i : -i;
      }
      if (interest < 0n) interest = 0n;
      return { commitmentId: l.commitmentId, history, netCashCents: netCash(history), interestCents: interest };
    });

    // RETURN: the same amounts come off the earlier investors, pro rata to their own balance in each role.
    const earlier: VehicleEqualisation['earlier'] = [];
    if (v.choice === 'return') {
      const given = new Map(inp.earlier.map((e) => [e.commitmentId, zeroHistory()]));
      for (const role of HISTORY_ROLES) {
        const taken = late.reduce((t, l) => t + l.history[role], 0n);
        if (taken === 0n) continue;
        const weights = inp.earlier.map((e) => { const b = bal(role, e.commitmentId); return b < 0n ? -b : b; });
        if (weights.every((w) => w === 0n)) throw new EqualisationEngineError(`${v.code}: nothing to transfer from earlier investors for ${role}.`);
        const s = allocateProRata(taken, weights);
        if (s.residual !== 0n) flags.push(`${v.code} ${role.replace(/_/g, ' ')}: ${s.residual} cent(s) of rounding on ${inp.earlier[s.residualIndex!]!.label}`);
        inp.earlier.forEach((e, i) => { given.get(e.commitmentId)![role] = -s.shares[i]!; });
      }
      for (const e of inp.earlier) {
        const h = given.get(e.commitmentId)!;
        earlier.push({ commitmentId: e.commitmentId, history: h, netCashCents: -netCash(h) });
      }
    }

    // Full true-up: every allocated result account re-shared by commitment across all investors.
    const trueUp: VehicleEqualisation['trueUp'] = [];
    for (const role of TRUE_UP_ROLES) {
      const total = all.reduce((t, i) => t + bal(role, i.commitmentId), 0n);
      if (total === 0n && all.every((i) => bal(role, i.commitmentId) === 0n)) continue;
      const s = allocateProRata(total, all.map((i) => i.commitmentCents));
      all.forEach((inv, i) => {
        const current = bal(role, inv.commitmentId);
        trueUp.push({ role, commitmentId: inv.commitmentId, currentCents: current, targetCents: s.shares[i]!, adjustmentCents: s.shares[i]! - current, rounding: s.residualIndex === i && s.residual !== 0n });
      });
      if (s.residual !== 0n) flags.push(`${v.code} ${role.replace(/_/g, ' ')}: ${s.residual} cent(s) of rounding on ${all[s.residualIndex!]!.label}`);
    }

    // Interest to earlier investors, pro rata to commitment.
    const interestTotal = late.reduce((t, l) => t + l.interestCents, 0n);
    const interestToEarlier = interestTotal > 0n
      ? (() => { const s = allocateProRata(interestTotal, inp.earlier.map((e) => e.commitmentCents)); return inp.earlier.map((e, i) => ({ commitmentId: e.commitmentId, cents: s.shares[i]! })); })()
      : [];

    // Catch-up fee in this vehicle.
    const fee = feeShares[vi]!;
    const gst = halfUp(fee, 10n);
    const ritc = halfUp(gst * BigInt(inp.ritcBp), 10_000n);
    if (feeResidualIndex === vi) flags.push(`${v.code}: catch-up fee split rounding`);
    const catchUpFee = { feeCents: fee, gstCents: gst, ritcCents: ritc, nonRecoverableGstCents: gst - ritc, owedCents: fee + gst };

    // The journal.
    const lines: Line[] = [];
    const add = (commitmentId: string | null, role: string, amountCents: Cents) => { if (amountCents !== 0n) lines.push({ commitmentId, role, amountCents }); };
    for (const l of late) {
      for (const role of HISTORY_ROLES) add(l.commitmentId, role, l.history[role]);
      add(null, 'call_receivable', l.netCashCents);                 // what the late closer owes (debit), or is owed (credit)
      add(null, 'other_receivables', l.interestCents);              // interest owed by the late closer
    }
    for (const e of earlier) {
      for (const role of HISTORY_ROLES) add(e.commitmentId, role, e.history[role]);
    }
    add(null, 'distributions_payable', -earlier.reduce((t, e) => t + e.netCashCents, 0n)); // owed to earlier investors (return)
    add(null, 'equalisation_interest_payable', -interestTotal);
    for (const t of trueUp) add(t.commitmentId, t.role, t.adjustmentCents);
    add(null, 'management_fees', catchUpFee.feeCents);
    add(null, 'non_recoverable_gst', catchUpFee.nonRecoverableGstCents);
    add(null, 'gst_receivable', catchUpFee.ritcCents);
    add(null, 'management_fee_payable', -catchUpFee.owedCents);

    return { vehicleId: v.vehicleId, code: v.code, choice: v.choice, late, earlier, trueUp, interestCents: interestTotal, interestToEarlier, catchUpFee, lines, roundingFlags: flags };
  });

  const proposal: EqualisationProposal = {
    inputs: inp, vehicles, catchUpFeeTotalCents: feeTotal,
    totals: {
      netCashFromLateCents: vehicles.reduce((t, v) => t + v.late.reduce((u, l) => u + l.netCashCents, 0n), 0n),
      netCashToEarlierCents: vehicles.reduce((t, v) => t + v.earlier.reduce((u, e) => u + e.netCashCents, 0n), 0n),
      interestCents: vehicles.reduce((t, v) => t + v.interestCents, 0n),
      catchUpFeeOwedCents: vehicles.reduce((t, v) => t + v.catchUpFee.owedCents, 0n),
    },
  };
  validateEqualisation(proposal);
  return proposal;
}

/** Checks a proposal before anything posts: balanced journals, zero-sum transfers and true-ups, and everyone equal. */
export function validateEqualisation(p: EqualisationProposal): void {
  const problems: string[] = [];
  const all = [...p.inputs.earlier, ...p.inputs.late];
  const totalCommit = all.reduce((t, i) => t + i.commitmentCents, 0n);
  // Tolerance for "equal": one cent per rounding step involved.
  const tolerance = BigInt(p.inputs.vehicles.length * (HISTORY_ROLES.length + TRUE_UP_ROLES.length + 2));

  for (const v of p.vehicles) {
    const sum = v.lines.reduce((t, l) => t + l.amountCents, 0n);
    if (sum !== 0n) problems.push(`${v.code}: the journal does not balance (${sum} cents).`);
    if (v.choice === 'return') {
      for (const role of HISTORY_ROLES) {
        const net = v.late.reduce((t, l) => t + l.history[role], 0n) + v.earlier.reduce((t, e) => t + e.history[role], 0n);
        if (net !== 0n) problems.push(`${v.code}: the transfer of ${role} does not net to zero.`);
      }
    }
    for (const role of TRUE_UP_ROLES) {
      const adj = v.trueUp.filter((t) => t.role === role).reduce((s, t) => s + t.adjustmentCents, 0n);
      if (adj !== 0n) problems.push(`${v.code}: the ${role} true-up does not net to zero.`);
    }
    // After the closing, every investor's capital in the vehicle is in proportion to commitment.
    const vi = p.inputs.vehicles.find((x) => x.vehicleId === v.vehicleId)!;
    const after = new Map<string, bigint>();
    for (const inv of all) {
      let cap = 0n;
      for (const role of [...HISTORY_ROLES, ...TRUE_UP_ROLES]) cap += vi.balances[role]?.[inv.commitmentId] ?? 0n;
      after.set(inv.commitmentId, cap);
    }
    for (const l of v.lines) if (l.commitmentId) after.set(l.commitmentId, (after.get(l.commitmentId) ?? 0n) + l.amountCents);
    const totalCap = [...after.values()].reduce((a, b) => a + b, 0n);
    for (const inv of all) {
      const expected = halfUp(totalCap * inv.commitmentCents, totalCommit);
      const diff = after.get(inv.commitmentId)! - expected;
      if ((diff < 0n ? -diff : diff) > tolerance) problems.push(`${v.code}: ${inv.label}'s capital would not be in proportion (off by ${diff} cents).`);
    }
  }
  if (problems.length) throw new EqualisationEngineError(`The closing would not leave everyone equal:\n- ${problems.join('\n- ')}`);
}
