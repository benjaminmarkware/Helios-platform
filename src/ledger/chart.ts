import type pg from 'pg';

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

/** Every account has a role, so engines and balances never depend on account names or codes. */
export type AccountRole =
  | 'cash'
  | 'call_receivable'
  | 'other_receivables'
  | 'investments_cost'
  | 'investments_unrealised'
  | 'distributions_payable'
  | 'accrued_expenses'
  | 'management_fee_payable'
  | 'equalisation_interest_payable'
  | 'contributed_capital'
  | 'distributions_roc'
  | 'distributions_roc_recallable'
  | 'distributions_income'
  | 'allocated_income'
  | 'allocated_expenses'
  | 'allocated_realised'
  | 'allocated_unrealised'
  | 'interest_income'
  | 'other_income'
  | 'management_fees'
  | 'management_fee_offsets'
  | 'non_recoverable_gst'
  | 'gst_receivable'
  | 'fund_expenses'
  | 'realised_gain'
  | 'unrealised_movement';

export interface AccountDef {
  code: string;
  name: string;
  type: AccountType;
  role: AccountRole;
  /** Investor capital account lines must name a position. */
  requiresPosition: boolean;
}

/** Milestone 1 chart of accounts, created for every vehicle (docs/SPEC.md, Ledger design). */
export const STANDARD_CHART: readonly AccountDef[] = [
  { code: '1000', name: 'Cash at bank', type: 'asset', role: 'cash', requiresPosition: false },
  { code: '1100', name: 'Capital call receivable', type: 'asset', role: 'call_receivable', requiresPosition: false },
  { code: '1150', name: 'Other receivables', type: 'asset', role: 'other_receivables', requiresPosition: false },
  { code: '1160', name: 'GST receivable', type: 'asset', role: 'gst_receivable', requiresPosition: false },
  { code: '1200', name: 'Investments at cost', type: 'asset', role: 'investments_cost', requiresPosition: false },
  { code: '1210', name: 'Unrealised gain/(loss) on investments', type: 'asset', role: 'investments_unrealised', requiresPosition: false },
  { code: '2000', name: 'Distributions payable', type: 'liability', role: 'distributions_payable', requiresPosition: false },
  { code: '2100', name: 'Accrued expenses', type: 'liability', role: 'accrued_expenses', requiresPosition: false },
  { code: '2200', name: 'Management fee payable', type: 'liability', role: 'management_fee_payable', requiresPosition: false },
  { code: '2300', name: 'Equalisation interest payable to investors', type: 'liability', role: 'equalisation_interest_payable', requiresPosition: false },
  { code: '3000', name: 'Contributed capital', type: 'equity', role: 'contributed_capital', requiresPosition: true },
  { code: '3100', name: 'Distributions - return of capital', type: 'equity', role: 'distributions_roc', requiresPosition: true },
  { code: '3110', name: 'Distributions - return of capital (recallable)', type: 'equity', role: 'distributions_roc_recallable', requiresPosition: true },
  { code: '3200', name: 'Distributions - income/gains', type: 'equity', role: 'distributions_income', requiresPosition: true },
  { code: '3300', name: 'Allocated income', type: 'equity', role: 'allocated_income', requiresPosition: true },
  { code: '3310', name: 'Allocated expenses', type: 'equity', role: 'allocated_expenses', requiresPosition: true },
  { code: '3320', name: 'Allocated realised gain/(loss)', type: 'equity', role: 'allocated_realised', requiresPosition: true },
  { code: '3330', name: 'Allocated unrealised gain/(loss)', type: 'equity', role: 'allocated_unrealised', requiresPosition: true },
  { code: '4000', name: 'Interest income', type: 'income', role: 'interest_income', requiresPosition: false },
  { code: '4100', name: 'Other income', type: 'income', role: 'other_income', requiresPosition: false },
  { code: '4200', name: 'Realised gain/(loss)', type: 'income', role: 'realised_gain', requiresPosition: false },
  { code: '4300', name: 'Unrealised gain/(loss) movement', type: 'income', role: 'unrealised_movement', requiresPosition: false },
  { code: '5000', name: 'Management fees', type: 'expense', role: 'management_fees', requiresPosition: false },
  { code: '5010', name: 'Management fee offsets', type: 'expense', role: 'management_fee_offsets', requiresPosition: false },
  { code: '5020', name: 'Non-recoverable GST on management fees', type: 'expense', role: 'non_recoverable_gst', requiresPosition: false },
  { code: '5100', name: 'Fund expenses', type: 'expense', role: 'fund_expenses', requiresPosition: false },
];

/**
 * Adds any standard accounts a vehicle does not have yet (for vehicles created before the chart grew), inside the
 * caller's transaction. Account writes are registry writes: call this only while applying an approved change.
 * Returns the codes added.
 */
export async function addMissingStandardAccounts(client: pg.PoolClient, vehicleId: string): Promise<string[]> {
  const have = new Set((await client.query<{ role: string }>('SELECT role FROM account WHERE vehicle_id = $1', [vehicleId])).rows.map((r) => r.role));
  const added: string[] = [];
  for (const a of STANDARD_CHART.filter((x) => !have.has(x.role))) {
    await client.query(
      `INSERT INTO account (vehicle_id, code, name, account_type, role, requires_position) VALUES ($1, $2, $3, $4, $5, $6)`,
      [vehicleId, a.code, a.name, a.type, a.role, a.requiresPosition]);
    added.push(`${a.code} ${a.name}`);
  }
  return added;
}

/** Creates the standard chart for a vehicle inside the caller's transaction. Returns account ids by role. */
export async function createStandardChart(
  client: pg.PoolClient,
  vehicleId: string,
): Promise<Record<AccountRole, string>> {
  const ids = {} as Record<AccountRole, string>;
  for (const a of STANDARD_CHART) {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO account (vehicle_id, code, name, account_type, role, requires_position)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [vehicleId, a.code, a.name, a.type, a.role, a.requiresPosition],
    );
    ids[a.role] = rows[0]!.id;
  }
  return ids;
}
