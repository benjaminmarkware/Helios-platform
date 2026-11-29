import type pg from 'pg';
import type { Cents } from '../money.js';

export interface TrialBalanceRow {
  accountId: string;
  code: string;
  name: string;
  type: string;
  role: string | null;
  /** Debit balance positive, credit balance negative. */
  balanceCents: Cents;
}

export interface TrialBalance {
  vehicleId: string;
  asAt: string;
  rows: TrialBalanceRow[];
  /** Always zero for a sound ledger: the sum of every account balance. */
  netCents: Cents;
}

/** Trial balance for one vehicle as at a date (inclusive). */
export async function trialBalance(pool: pg.Pool, vehicleId: string, asAt: string): Promise<TrialBalance> {
  const { rows } = await pool.query<{
    account_id: string; code: string; name: string; account_type: string; role: string | null; balance_cents: string;
  }>('SELECT account_id, code, name, account_type, role, balance_cents::text FROM account_balances_as_at($1, $2)',
    [vehicleId, asAt]);
  const out = rows.map((r) => ({
    accountId: r.account_id, code: r.code, name: r.name, type: r.account_type, role: r.role,
    balanceCents: BigInt(r.balance_cents),
  }));
  return { vehicleId, asAt, rows: out, netCents: out.reduce((s, r) => s + r.balanceCents, 0n) };
}

export interface CommitmentBalance {
  commitmentId: string;
  commitmentCents: Cents;
  contributedCents: Cents;
  recallableDistributedCents: Cents;
  undrawnCents: Cents;
}

export async function commitmentBalances(pool: pg.Pool | pg.PoolClient, fundId: string): Promise<CommitmentBalance[]> {
  const { rows } = await pool.query<Record<string, string>>(
    `SELECT commitment_id, commitment_cents::text, contributed_cents::text,
            recallable_distributed_cents::text, undrawn_cents::text
     FROM v_commitment_balance WHERE fund_id = $1`, [fundId]);
  return rows.map((r) => ({
    commitmentId: r.commitment_id!,
    commitmentCents: BigInt(r.commitment_cents!),
    contributedCents: BigInt(r.contributed_cents!),
    recallableDistributedCents: BigInt(r.recallable_distributed_cents!),
    undrawnCents: BigInt(r.undrawn_cents!),
  }));
}

export interface PositionCapital {
  positionId: string;
  commitmentId: string;
  vehicleId: string;
  contributedCents: Cents;
  returnOfCapitalCents: Cents;
  recallableDistributedCents: Cents;
  incomeDistributedCents: Cents;
  allocatedResultCents: Cents;
  netCapitalCents: Cents;
  netContributedCents: Cents;
}

export async function positionCapital(pool: pg.Pool | pg.PoolClient, vehicleId: string): Promise<PositionCapital[]> {
  const { rows } = await pool.query<Record<string, string>>(
    `SELECT position_id, commitment_id, vehicle_id, contributed_cents::text, return_of_capital_cents::text,
            recallable_distributed_cents::text, income_distributed_cents::text, allocated_result_cents::text,
            net_capital_cents::text, net_contributed_cents::text
     FROM v_position_capital WHERE vehicle_id = $1`, [vehicleId]);
  return rows.map((r) => ({
    positionId: r.position_id!,
    commitmentId: r.commitment_id!,
    vehicleId: r.vehicle_id!,
    contributedCents: BigInt(r.contributed_cents!),
    returnOfCapitalCents: BigInt(r.return_of_capital_cents!),
    recallableDistributedCents: BigInt(r.recallable_distributed_cents!),
    incomeDistributedCents: BigInt(r.income_distributed_cents!),
    allocatedResultCents: BigInt(r.allocated_result_cents!),
    netCapitalCents: BigInt(r.net_capital_cents!),
    netContributedCents: BigInt(r.net_contributed_cents!),
  }));
}
