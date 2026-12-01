import type { Cents } from '../money.js';
import { allocateProRata, formatAud } from '../money.js';

/**
 * Quarter-end allocation engine — PURE: no database access.
 *
 * Basis (decided by Ben, 29 Nov 2026): closed-ended funds treat every investor as if they entered at first close,
 * so each vehicle's result for the period is allocated by each investor's share of NET CONTRIBUTED CAPITAL IN
 * THAT VEHICLE AT PERIOD END (contributed less capital returned, after all of the period's calls and distributions).
 *
 * Each P&L account is allocated separately (so every account and every investor reconciles), then closed to zero
 * against the investor's matching "allocated" capital account. Rounding residual goes to the largest participant.
 *
 * `participants` is a list on purpose: Milestone 2 will narrow it for investment-specific items (exclusions).
 */

export type PnlRole =
  | 'interest_income' | 'other_income' | 'management_fees' | 'management_fee_offsets' | 'non_recoverable_gst' | 'fund_expenses'
  | 'realised_gain' | 'unrealised_movement';
export type AllocatedRole = 'allocated_income' | 'allocated_expenses' | 'allocated_realised' | 'allocated_unrealised';

export const ALLOCATED_FOR: Record<PnlRole, AllocatedRole> = {
  interest_income: 'allocated_income',
  other_income: 'allocated_income',
  management_fees: 'allocated_expenses',
  management_fee_offsets: 'allocated_expenses',
  non_recoverable_gst: 'allocated_expenses',
  fund_expenses: 'allocated_expenses',
  realised_gain: 'allocated_realised',
  unrealised_movement: 'allocated_unrealised',
};

export interface PnlBalance {
  accountId: string;
  role: PnlRole;
  /** Ledger sign: debit positive (expense, loss), credit negative (income, gain). */
  balanceCents: Cents;
}

export interface Participant {
  positionId: string;
  label: string;
  weightCents: Cents;
}

export interface AllocationLine {
  accountId: string;
  amountCents: Cents;
  positionId?: string;
}

export interface AllocationProposal {
  lines: AllocationLine[];
  /** Per position, per allocated role: the investor's share (positive = profit to the investor). */
  byPosition: Map<string, Partial<Record<AllocatedRole, Cents>>>;
  roundingAdjustments: number;
}

export class CloseEngineError extends Error {
  constructor(readonly problems: string[]) {
    super(`The quarter-end allocation cannot be made:\n- ${problems.join('\n- ')}`);
    this.name = 'CloseEngineError';
  }
}

export function proposeAllocation(
  pnl: PnlBalance[],
  participants: Participant[],
  allocatedAccounts: Record<AllocatedRole, string>,
): AllocationProposal {
  const live = pnl.filter((p) => p.balanceCents !== 0n);
  const eligible = participants.filter((p) => p.weightCents > 0n);
  const lines: AllocationLine[] = [];
  const byPosition = new Map<string, Partial<Record<AllocatedRole, Cents>>>();
  let roundingAdjustments = 0;
  if (live.length === 0) return { lines, byPosition, roundingAdjustments };
  if (eligible.length === 0) {
    throw new CloseEngineError([`There is a result of ${formatAud(-live.reduce((s, p) => s + p.balanceCents, 0n))} but no investor has capital in the vehicle to allocate it to.`]);
  }

  const weights = eligible.map((p) => p.weightCents);
  for (const acc of live) {
    const target = ALLOCATED_FOR[acc.role];
    const { shares, residual } = allocateProRata(acc.balanceCents, weights);
    if (residual !== 0n) roundingAdjustments++;
    lines.push({ accountId: acc.accountId, amountCents: -acc.balanceCents }); // close the P&L account to zero
    eligible.forEach((p, i) => {
      const share = shares[i]!;
      if (share === 0n) return;
      lines.push({ accountId: allocatedAccounts[target], amountCents: share, positionId: p.positionId });
      const mine = byPosition.get(p.positionId) ?? {};
      mine[target] = (mine[target] ?? 0n) - share; // shown as profit-positive
      byPosition.set(p.positionId, mine);
    });
  }

  const net = lines.reduce((s, l) => s + l.amountCents, 0n);
  if (net !== 0n) throw new CloseEngineError([`Allocation does not balance (${formatAud(net)}).`]);
  return { lines, byPosition, roundingAdjustments };
}
