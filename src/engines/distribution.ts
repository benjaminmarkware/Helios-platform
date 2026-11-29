import type { Cents } from '../money.js';
import { allocateProRata, formatAud } from '../money.js';

/**
 * Distribution engine — PURE: no database access.
 *
 * Rules (CLAUDE.md, docs/SPEC.md):
 *  - A vehicle's distribution is split by each investor's NET CONTRIBUTED CAPITAL IN THAT VEHICLE
 *    (contributed less capital already returned), not by commitment.
 *  - Each type (return of capital, income, realised gain) is allocated separately, so rows and columns reconcile.
 *  - The recallable part of a return of capital is allocated with the same weights; it adds back to undrawn.
 *  - Whole cents; residual to the largest position, flagged.
 *  - Return of capital can't exceed the capital still in the vehicle.
 *  - Carried interest is refused here: it needs the waterfall engine (a later milestone).
 */

export interface DistributionComponent {
  componentId: string;
  vehicleId: string;
  vehicleCode: string;
  amounts: Array<{ purpose: string; amountCents: Cents; recallableCents: Cents }>;
}

export interface DistributionPosition {
  positionId: string;
  vehicleId: string;
  commitmentId: string;
  label: string;
  netContributedCents: Cents;
}

export interface ProposedDistributionPurpose {
  purpose: string;
  amountCents: Cents;
  recallableCents: Cents;
  isRoundingAdjustment: boolean;
}

export interface ProposedDistributionLine {
  componentId: string;
  vehicleId: string;
  positionId: string;
  commitmentId: string;
  amountCents: Cents;
  purposes: ProposedDistributionPurpose[];
  isRoundingAdjustment: boolean;
}

export interface DistributionProposal {
  lines: ProposedDistributionLine[];
  roundingAdjustments: number;
}

export class DistributionEngineError extends Error {
  constructor(readonly problems: string[]) {
    super(`The distribution cannot be posted:\n- ${problems.join('\n- ')}`);
    this.name = 'DistributionEngineError';
  }
}

export function proposeDistribution(
  components: DistributionComponent[],
  positions: DistributionPosition[],
): DistributionProposal {
  const problems: string[] = [];
  const lines: ProposedDistributionLine[] = [];
  let roundingAdjustments = 0;

  for (const comp of [...components].sort((a, b) => a.vehicleCode.localeCompare(b.vehicleCode))) {
    if (comp.amounts.some((a) => a.purpose === 'carried_interest')) {
      problems.push(`${comp.vehicleCode}: carried interest needs the waterfall engine, which is not built yet.`);
      continue;
    }
    const eligible = positions.filter((p) => p.vehicleId === comp.vehicleId && p.netContributedCents > 0n);
    const capital = eligible.reduce((s, p) => s + p.netContributedCents, 0n);
    if (eligible.length === 0) {
      problems.push(`${comp.vehicleCode}: no investor has capital in this vehicle to distribute to.`);
      continue;
    }
    const roc = comp.amounts.find((a) => a.purpose === 'return_of_capital')?.amountCents ?? 0n;
    if (roc > capital) {
      problems.push(`${comp.vehicleCode}: return of capital ${formatAud(roc)} exceeds the capital in the vehicle (${formatAud(capital)}).`);
      continue;
    }

    const weights = eligible.map((p) => p.netContributedCents);
    const perPurpose = comp.amounts.map((a) => {
      const amt = allocateProRata(a.amountCents, weights);
      const rec = a.recallableCents > 0n ? allocateProRata(a.recallableCents, weights) : null;
      if (amt.residual !== 0n) roundingAdjustments++;
      return { purpose: a.purpose, amt, rec };
    });

    eligible.forEach((pos, i) => {
      const purposes = perPurpose
        .map((p) => ({
          purpose: p.purpose,
          amountCents: p.amt.shares[i]!,
          recallableCents: p.rec ? p.rec.shares[i]! : 0n,
          isRoundingAdjustment: p.amt.residualIndex === i || (p.rec?.residualIndex === i),
        }))
        .filter((p) => p.amountCents !== 0n);
      for (const p of purposes) {
        if (p.recallableCents > p.amountCents) {
          problems.push(`${comp.vehicleCode} / ${pos.label}: recallable share exceeds the amount after rounding.`);
        }
      }
      const amountCents = purposes.reduce((s, p) => s + p.amountCents, 0n);
      if (amountCents === 0n) return;
      lines.push({
        componentId: comp.componentId,
        vehicleId: comp.vehicleId,
        positionId: pos.positionId,
        commitmentId: pos.commitmentId,
        amountCents,
        purposes,
        isRoundingAdjustment: purposes.some((p) => p.isRoundingAdjustment),
      });
    });
  }

  if (problems.length) throw new DistributionEngineError(problems);
  const proposal = { lines, roundingAdjustments };
  validateDistributionProposal(components, proposal);
  return proposal;
}

export function validateDistributionProposal(components: DistributionComponent[], proposal: DistributionProposal): void {
  const problems: string[] = [];
  for (const comp of components) {
    for (const a of comp.amounts) {
      const parts = proposal.lines
        .filter((l) => l.componentId === comp.componentId)
        .flatMap((l) => l.purposes)
        .filter((p) => p.purpose === a.purpose);
      const amt = parts.reduce((s, p) => s + p.amountCents, 0n);
      const rec = parts.reduce((s, p) => s + p.recallableCents, 0n);
      if (amt !== a.amountCents) problems.push(`${comp.vehicleCode} ${a.purpose}: lines total ${formatAud(amt)} but ${formatAud(a.amountCents)} was set.`);
      if (rec !== a.recallableCents) problems.push(`${comp.vehicleCode} ${a.purpose}: recallable lines total ${formatAud(rec)} but ${formatAud(a.recallableCents)} was set.`);
    }
  }
  if (problems.length) throw new DistributionEngineError(problems);
}
