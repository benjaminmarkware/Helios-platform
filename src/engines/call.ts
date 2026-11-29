import type { Cents } from '../money.js';
import { allocateProRata, formatAud } from '../money.js';

/**
 * Capital call engine — PURE: no database access. Takes the approved event and the current commitment
 * balances, returns a proposed allocation. Validation runs on the proposal; only a valid proposal is posted.
 *
 * Rules (CLAUDE.md, docs/SPEC.md):
 *  - Every active commitment in the fund takes part in every vehicle component, pro rata to commitment.
 *  - Each purpose (investment, management fee, ...) is allocated separately, so investor rows AND purpose
 *    columns both reconcile exactly to what the GP set.
 *  - Amounts in whole cents; any rounding residual goes to the largest commitment and is flagged.
 *  - Components are processed in vehicle-code order; "undrawn before" is a running balance across them.
 *  - No commitment may be drawn beyond its total across all vehicles.
 */

export interface CallComponent {
  componentId: string;
  vehicleId: string;
  vehicleCode: string;
  amounts: Array<{ purpose: string; amountCents: Cents }>;
}

export interface CallCommitment {
  commitmentId: string;
  label: string;
  commitmentCents: Cents;
  undrawnCents: Cents;
}

export interface ProposedPurpose {
  purpose: string;
  amountCents: Cents;
  isRoundingAdjustment: boolean;
}

export interface ProposedLine {
  componentId: string;
  vehicleId: string;
  commitmentId: string;
  amountCents: Cents;
  purposes: ProposedPurpose[];
  isRoundingAdjustment: boolean;
  undrawnBeforeCents: Cents;
}

export interface CallProposal {
  lines: ProposedLine[];
  /** Undrawn per commitment after the whole call. */
  undrawnAfter: Map<string, Cents>;
  roundingAdjustments: number;
}

export class CallEngineError extends Error {
  constructor(readonly problems: string[]) {
    super(`The capital call cannot be posted:\n- ${problems.join('\n- ')}`);
    this.name = 'CallEngineError';
  }
}

export function proposeCapitalCall(components: CallComponent[], commitments: CallCommitment[]): CallProposal {
  if (commitments.length === 0) throw new CallEngineError(['There are no active commitments in this fund.']);
  if (components.length === 0) throw new CallEngineError(['The call has no vehicle components.']);

  const ordered = [...components].sort((a, b) => a.vehicleCode.localeCompare(b.vehicleCode));
  const weights = commitments.map((c) => c.commitmentCents);
  const running = new Map(commitments.map((c) => [c.commitmentId, c.undrawnCents]));
  const lines: ProposedLine[] = [];
  let roundingAdjustments = 0;

  for (const comp of ordered) {
    // Allocate every purpose separately across all commitments.
    const perPurpose = comp.amounts.map((a) => {
      const r = allocateProRata(a.amountCents, weights);
      if (r.residual !== 0n) roundingAdjustments++;
      return { purpose: a.purpose, ...r };
    });

    commitments.forEach((cm, i) => {
      const purposes: ProposedPurpose[] = perPurpose
        .map((p) => ({ purpose: p.purpose, amountCents: p.shares[i]!, isRoundingAdjustment: p.residualIndex === i }))
        .filter((p) => p.amountCents !== 0n);
      const amountCents = purposes.reduce((s, p) => s + p.amountCents, 0n);
      if (amountCents === 0n) return;
      const before = running.get(cm.commitmentId)!;
      running.set(cm.commitmentId, before - amountCents);
      lines.push({
        componentId: comp.componentId,
        vehicleId: comp.vehicleId,
        commitmentId: cm.commitmentId,
        amountCents,
        purposes,
        isRoundingAdjustment: purposes.some((p) => p.isRoundingAdjustment),
        undrawnBeforeCents: before,
      });
    });
  }

  const proposal = { lines, undrawnAfter: running, roundingAdjustments };
  validateCallProposal(components, commitments, proposal);
  return proposal;
}

/** Independent checks on a proposal. Throws CallEngineError listing every problem found. */
export function validateCallProposal(
  components: CallComponent[],
  commitments: CallCommitment[],
  proposal: CallProposal,
): void {
  const problems: string[] = [];
  for (const comp of components) {
    for (const a of comp.amounts) {
      const allocated = proposal.lines
        .filter((l) => l.componentId === comp.componentId)
        .flatMap((l) => l.purposes)
        .filter((p) => p.purpose === a.purpose)
        .reduce((s, p) => s + p.amountCents, 0n);
      if (allocated !== a.amountCents) {
        problems.push(`${comp.vehicleCode} ${a.purpose}: investor lines total ${formatAud(allocated)} but ${formatAud(a.amountCents)} was set.`);
      }
    }
  }
  for (const l of proposal.lines) {
    if (l.amountCents <= 0n || l.purposes.some((p) => p.amountCents < 0n)) problems.push('An investor line is not positive.');
  }
  for (const cm of commitments) {
    const after = proposal.undrawnAfter.get(cm.commitmentId)!;
    if (after < 0n) {
      problems.push(`${cm.label} would be called ${formatAud(-after)} beyond its commitment of ${formatAud(cm.commitmentCents)} (undrawn before this call: ${formatAud(cm.undrawnCents)}).`);
    }
  }
  if (problems.length) throw new CallEngineError(problems);
}
