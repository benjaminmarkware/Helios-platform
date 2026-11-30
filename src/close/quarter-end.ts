import type pg from 'pg';
import { withActor, logRefusals } from '../db/actor.js';
import { insertJournals } from '../ledger/post.js';
import type { Cents } from '../money.js';
import { formatAud } from '../money.js';
import { ALLOCATED_FOR, proposeAllocation, type AllocatedRole, type PnlBalance, type PnlRole } from '../engines/close.js';

/**
 * Quarter-end close for one vehicle's period.
 *
 *  1. startClosing (src/ledger/periods.ts) — only quarter-end journals may post from now on.
 *  2. prepareClose  — the preparer enters the bank statement closing balance and the investments' fair value
 *                     (from the underlying fund / portfolio statements).
 *  3. approveClose  — a different person approves. In ONE transaction the system:
 *       a. posts a valuation journal taking investments to fair value (Dr/Cr Unrealised gain/(loss) on investments,
 *          Cr/Dr Unrealised gain/(loss) movement);
 *       b. allocates every P&L account to investors by net contributed capital in the vehicle at period end,
 *          closing the P&L accounts to zero;
 *       c. runs the close checklist; if ANY check fails, nothing is posted and the reasons are returned;
 *       d. records the checks and locks the period. (The database refuses a lock without a passed close.)
 */

export class CloseError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid_state' | 'maker_checker' | 'checks_failed' | 'invalid',
    message: string,
    readonly failedChecks: CheckResult[] = [],
  ) {
    super(message);
    this.name = 'CloseError';
  }
}

export interface CheckResult {
  check: string;
  passed: boolean;
  detail: string;
}

export interface CloseResult {
  closeId: string;
  periodId: string;
  valuationJournalId: string | null;
  allocationJournalId: string | null;
  checks: CheckResult[];
  warnings: string[];
}

// Every P&L role the allocation engine knows about (one list, so the close and the engine cannot drift apart).
const PNL_ROLES = Object.keys(ALLOCATED_FOR) as PnlRole[];
const ALLOCATED_ROLES: AllocatedRole[] = ['allocated_income', 'allocated_expenses', 'allocated_realised', 'allocated_unrealised'];

export async function prepareClose(
  pool: pg.Pool,
  args: { actor: string; periodId: string; bankStatementBalanceCents: Cents; investmentsFairValueCents: Cents; note?: string },
): Promise<string> {
  return logRefusals(pool, args.actor, 'prepareClose', async () => {
    if (args.investmentsFairValueCents < 0n) throw new CloseError('invalid', 'Investments fair value cannot be negative.');
    return withActor(pool, args.actor, async (c) => {
      const p = (await c.query<{ status: string }>('SELECT status FROM period WHERE id = $1', [args.periodId])).rows[0];
      if (!p) throw new CloseError('not_found', 'Period not found.');
      if (p.status !== 'closing') throw new CloseError('invalid_state', `Start closing the period before preparing the close (it is ${p.status}).`);
      return (await c.query<{ id: string }>(
        `INSERT INTO period_close (period_id, bank_statement_balance_cents, investments_fair_value_cents, note, prepared_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [args.periodId, args.bankStatementBalanceCents.toString(), args.investmentsFairValueCents.toString(), args.note ?? null, args.actor],
      )).rows[0]!.id;
    });
  });
}

export async function rejectClose(pool: pg.Pool, args: { actor: string; closeId: string; reason: string }): Promise<void> {
  return logRefusals(pool, args.actor, 'rejectClose', async () => {
    if (!args.reason.trim()) throw new CloseError('invalid', 'A rejection needs a reason.');
    await withActor(pool, args.actor, async (c) => {
      const pc = (await c.query<{ prepared_by: string }>('SELECT prepared_by FROM period_close WHERE id = $1 FOR UPDATE', [args.closeId])).rows[0];
      if (!pc) throw new CloseError('not_found', 'Close not found.');
      if (pc.prepared_by === args.actor) throw new CloseError('maker_checker', 'Someone other than the preparer must decide.');
      await c.query(
        "UPDATE period_close SET status = 'rejected', decided_by = $2, decided_at = now(), rejection_reason = $3 WHERE id = $1",
        [args.closeId, args.actor, args.reason]);
    });
  });
}

/** Sum of an account role's lines in a vehicle up to and including a date. */
async function roleBalance(c: pg.PoolClient, vehicleId: string, roles: string[], asAt: string): Promise<Cents> {
  const { rows } = await c.query<{ s: string }>(
    `SELECT coalesce(sum(l.amount_cents), 0)::text AS s
     FROM journal_line l JOIN journal j ON j.id = l.journal_id JOIN account a ON a.id = l.account_id
     WHERE a.vehicle_id = $1 AND a.role = ANY($2) AND j.journal_date <= $3`, [vehicleId, roles, asAt]);
  return BigInt(rows[0]!.s);
}

export async function approveClose(pool: pg.Pool, args: { actor: string; closeId: string }): Promise<CloseResult> {
  return logRefusals(pool, args.actor, 'approveClose', async () => {
    return withActor(pool, args.actor, async (c) => {
      const pc = (await c.query<{
        id: string; period_id: string; status: string; prepared_by: string; bank: string; fv: string;
      }>(
        `SELECT id, period_id, status, prepared_by, bank_statement_balance_cents::text AS bank,
                investments_fair_value_cents::text AS fv
         FROM period_close WHERE id = $1 FOR UPDATE`, [args.closeId])).rows[0];
      if (!pc) throw new CloseError('not_found', 'Close not found.');
      if (pc.status !== 'prepared') throw new CloseError('invalid_state', `This close has already been ${pc.status}.`);
      if (pc.prepared_by === args.actor) throw new CloseError('maker_checker', 'You prepared this close, so someone else must approve it.');

      const period = (await c.query<{ status: string; vehicle_id: string; end_date: string; fund_id: string; code: string }>(
        `SELECT p.status, p.vehicle_id, to_char(p.end_date, 'YYYY-MM-DD') AS end_date, v.fund_id, v.code
         FROM period p JOIN vehicle v ON v.id = p.vehicle_id WHERE p.id = $1 FOR UPDATE`, [pc.period_id])).rows[0]!;
      if (period.status !== 'closing') throw new CloseError('invalid_state', `The period must be closing (it is ${period.status}).`);
      const { vehicle_id: vehicleId, end_date: end } = period;
      const acct = new Map((await c.query<{ role: string; id: string }>(
        'SELECT role, id FROM account WHERE vehicle_id = $1', [vehicleId])).rows.map((r) => [r.role, r.id]));
      const posting = { actor: args.actor, preparedBy: pc.prepared_by, approvedBy: args.actor };

      // a. Valuation to fair value.
      const fairValue = BigInt(pc.fv);
      const carrying = await roleBalance(c, vehicleId, ['investments_cost', 'investments_unrealised'], end);
      const uplift = fairValue - carrying;
      let valuationJournalId: string | null = null;
      if (uplift !== 0n) {
        [valuationJournalId] = await insertJournals(c, {
          ...posting,
          journals: [{
            vehicleId, date: end, sourceType: 'quarter_end', sourceId: pc.id,
            description: `Investments to fair value at ${end} (${period.code}): ${formatAud(uplift)}`,
            lines: [
              { accountId: acct.get('investments_unrealised')!, amountCents: uplift },
              { accountId: acct.get('unrealised_movement')!, amountCents: -uplift },
            ],
          }],
        }) as [string];
      }

      // b. Allocate every P&L account by net contributed capital in the vehicle at period end.
      const pnl: PnlBalance[] = [];
      for (const role of PNL_ROLES.filter((r) => acct.has(r))) { // vehicles created before an account existed lack it
        pnl.push({ accountId: acct.get(role)!, role, balanceCents: await roleBalance(c, vehicleId, [role], end) });
      }
      const participants = (await c.query<{ position_id: string; legal_name: string; net: string }>(
        `SELECT p.id AS position_id, ie.legal_name,
                (-coalesce(sum(l.amount_cents) FILTER (WHERE a.role IN
                   ('contributed_capital', 'distributions_roc', 'distributions_roc_recallable') AND j.journal_date <= $2), 0))::text AS net
         FROM position p
         JOIN commitment cm ON cm.id = p.commitment_id
         JOIN investor_entity ie ON ie.id = cm.investor_entity_id
         LEFT JOIN journal_line l ON l.position_id = p.id
         LEFT JOIN journal j ON j.id = l.journal_id
         LEFT JOIN account a ON a.id = l.account_id
         WHERE p.vehicle_id = $1
         GROUP BY p.id, ie.legal_name, cm.close_date, cm.created_at, cm.id
         ORDER BY cm.close_date, cm.created_at, cm.id`, [vehicleId, end])).rows
        .map((r) => ({ positionId: r.position_id, label: r.legal_name, weightCents: BigInt(r.net) }));
      const allocated = Object.fromEntries(ALLOCATED_ROLES.map((r) => [r, acct.get(r)!])) as Record<AllocatedRole, string>;
      const proposal = proposeAllocation(pnl, participants, allocated);
      let allocationJournalId: string | null = null;
      if (proposal.lines.length) {
        [allocationJournalId] = await insertJournals(c, {
          ...posting,
          journals: [{
            vehicleId, date: end, sourceType: 'quarter_end', sourceId: pc.id,
            description: `Quarter-end allocation to investors at ${end} (${period.code})`,
            lines: proposal.lines.map((l) => ({ accountId: l.accountId, amountCents: l.amountCents, ...(l.positionId ? { positionId: l.positionId } : {}) })),
          }],
        }) as [string];
      }

      // c. Close checklist.
      const checks: CheckResult[] = [];
      const add = (check: string, passed: boolean, detail: string) => checks.push({ check, passed, detail });

      const tb = await roleBalanceAll(c, vehicleId, end);
      add('Trial balance nets to zero', tb === 0n, `Net ${formatAud(tb)}`);

      const pnlLeft = await roleBalance(c, vehicleId, PNL_ROLES, end);
      const pnlNonZero = (await Promise.all(PNL_ROLES.map(async (r) => [r, await roleBalance(c, vehicleId, [r], end)] as const)))
        .filter(([, v]) => v !== 0n);
      add('All results allocated to investors', pnlNonZero.length === 0,
        pnlNonZero.length ? `Unallocated: ${pnlNonZero.map(([r, v]) => `${r} ${formatAud(v)}`).join(', ')}` : `P&L accounts total ${formatAud(pnlLeft)}`);

      const cash = await roleBalance(c, vehicleId, ['cash'], end);
      const bank = BigInt(pc.bank);
      add('Bank ties to statement', cash === bank,
        `Ledger cash ${formatAud(cash)}; bank statement ${formatAud(bank)}${cash === bank ? '' : `; difference ${formatAud(cash - bank)}`}`);

      const investments = await roleBalance(c, vehicleId, ['investments_cost', 'investments_unrealised'], end);
      add('Investments tie to fair value', investments === fairValue,
        `Ledger ${formatAud(investments)}; fair value ${formatAud(fairValue)}`);

      const orphanEquity = BigInt((await c.query<{ s: string }>(
        `SELECT coalesce(sum(l.amount_cents), 0)::text AS s FROM journal_line l JOIN account a ON a.id = l.account_id
         JOIN journal j ON j.id = l.journal_id
         WHERE a.vehicle_id = $1 AND a.account_type = 'equity' AND l.position_id IS NULL AND j.journal_date <= $2`,
        [vehicleId, end])).rows[0]!.s);
      add('Investor capital accounts make up all of equity', orphanEquity === 0n, `Equity not in any capital account: ${formatAud(orphanEquity)}`);

      const pending = (await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM fund_event fe JOIN event_component ec ON ec.fund_event_id = fe.id
         WHERE ec.vehicle_id = $1 AND fe.event_date <= $2 AND fe.status IN ('draft', 'pending_approval', 'approved')`,
        [vehicleId, end])).rows[0]!.n;
      add('No unposted calls or distributions in the period', pending === '0', `${pending} unposted`);

      const warnings: string[] = [];
      const receivable = await roleBalance(c, vehicleId, ['call_receivable'], end);
      if (receivable !== 0n) warnings.push(`Capital calls outstanding from investors: ${formatAud(receivable)}`);
      if (proposal.roundingAdjustments) warnings.push(`${proposal.roundingAdjustments} rounding adjustment(s) in the allocation`);

      const failed = checks.filter((x) => !x.passed);
      if (failed.length) {
        throw new CloseError('checks_failed',
          `The close was not approved and nothing was posted. Failed checks:\n- ${failed.map((f) => `${f.check}: ${f.detail}`).join('\n- ')}`,
          failed);
      }

      // d. Record and lock.
      await c.query(
        "UPDATE period_close SET status = 'approved', decided_by = $2, decided_at = now(), checks = $3 WHERE id = $1",
        [pc.id, args.actor, JSON.stringify({ allPassed: true, checks, warnings, valuationJournalId, allocationJournalId })]);
      await c.query("UPDATE period SET status = 'locked', locked_by = $2, locked_at = now() WHERE id = $1", [pc.period_id, args.actor]);
      return { closeId: pc.id, periodId: pc.period_id, valuationJournalId, allocationJournalId, checks, warnings };
    });
  });
}

async function roleBalanceAll(c: pg.PoolClient, vehicleId: string, asAt: string): Promise<Cents> {
  const { rows } = await c.query<{ s: string }>(
    `SELECT coalesce(sum(l.amount_cents), 0)::text AS s
     FROM journal_line l JOIN journal j ON j.id = l.journal_id JOIN account a ON a.id = l.account_id
     WHERE a.vehicle_id = $1 AND j.journal_date <= $2`, [vehicleId, asAt]);
  return BigInt(rows[0]!.s);
}
