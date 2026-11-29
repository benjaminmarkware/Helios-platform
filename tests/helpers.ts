import pg from 'pg';
import { withActor } from '../src/db/actor.js';
import type { AccountRole } from '../src/ledger/chart.js';
import { approveChange, proposeChange, type Change } from '../src/registry/changes.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/helios_test';

// bigint columns come back as JS bigint, never as floating-point numbers.
pg.types.setTypeParser(20, (v) => BigInt(v));

export function makePool(): pg.Pool {
  return new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 4 });
}

let seq = 0;
const uniq = () => `${Date.now().toString(36)}-${(seq++).toString(36)}`;

export async function createUser(pool: pg.Pool, label: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    'INSERT INTO app_user (email, name) VALUES ($1, $2) RETURNING id',
    [`${label}-${uniq()}@test`, label],
  );
  return rows[0]!.id;
}

export interface TestFund {
  preparer: string;
  approver: string;
  fundId: string;
  vehicles: Record<'LP' | 'TA' | 'TB', { id: string; periodId: string; accounts: Record<AccountRole, string> }>;
  commitments: Record<string, string>; // investor label -> commitment id
}

/**
 * Creates a test fund with three vehicles (LP, Trust A, Trust B), a standard chart of accounts and an open
 * quarter per vehicle, and the given commitments (approved and active). Everything is written as `preparer`.
 */
/** Prepares a registry change as `preparer` and approves (applies) it as `approver`. */
export async function viaRegistry<T = Record<string, unknown>>(
  pool: pg.Pool, preparer: string, approver: string, change: Change,
): Promise<T> {
  const id = await proposeChange(pool, { actor: preparer, change });
  return (await approveChange(pool, { actor: approver, changeId: id })) as T;
}

/** Cents as plain dollars text, e.g. 1200000000n -> "12000000.00". */
export const dollars = (cents: bigint) => `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;

export async function createTestFund(
  pool: pg.Pool,
  commitments: Array<{ investor: string; amountCents: bigint }> = [],
): Promise<TestFund> {
  const preparer = await createUser(pool, 'preparer');
  const approver = await createUser(pool, 'approver');
  const reg = <T>(change: Change) => viaRegistry<T>(pool, preparer, approver, change);

  // Everything is set up through the registry, under maker-checker, exactly as in production.
  const { clientId } = await reg<{ clientId: string }>({ kind: 'create_client', name: 'Test GP' });
  const { fundId, vehicles: created } = await reg<{
    fundId: string; vehicles: Record<string, { vehicleId: string; periodId: string }>;
  }>({
    kind: 'create_fund', clientId, name: 'Test Fund I', isTest: true,
    firstPeriod: { startDate: '2026-10-01', endDate: '2026-12-31' },
    vehicles: [
      { code: 'LP', name: 'Test Fund I LP', vehicleType: 'limited_partnership', accountingBasis: 'capital_account', bank: { accountName: 'Test Fund I LP', bsb: '062-000', accountNumber: '11111111' } },
      { code: 'TA', name: 'Test Fund I Trust A', vehicleType: 'unit_trust', accountingBasis: 'capital_account', bank: { accountName: 'Test Fund I Trust A', bsb: '062-000', accountNumber: '22222222' } },
      { code: 'TB', name: 'Test Fund I Trust B', vehicleType: 'unit_trust', accountingBasis: 'capital_account', bank: { accountName: 'Test Fund I Trust B', bsb: '062-000', accountNumber: '33333333' } },
    ],
  });

  const vehicles = {} as TestFund['vehicles'];
  for (const code of ['LP', 'TA', 'TB'] as const) {
    const v = created[code]!;
    const { rows } = await pool.query<{ role: AccountRole; id: string }>(
      'SELECT role, id FROM account WHERE vehicle_id = $1', [v.vehicleId]);
    vehicles[code] = {
      id: v.vehicleId, periodId: v.periodId,
      accounts: Object.fromEntries(rows.map((r) => [r.role, r.id])) as Record<AccountRole, string>,
    };
  }

  const commitmentIds: Record<string, string> = {};
  for (const { investor, amountCents } of commitments) {
    const { entityIds } = await reg<{ entityIds: string[] }>({
      kind: 'create_investor', name: `Investor ${investor}`,
      entities: [{ legalName: `Investor ${investor} Pty Ltd`, kycStatus: 'approved' }],
    });
    const { commitmentId } = await reg<{ commitmentId: string }>({
      kind: 'create_commitment', fundId, investorEntityId: entityIds[0]!, amount: dollars(amountCents),
      closeDate: '2026-10-01',
    });
    commitmentIds[investor] = commitmentId;
  }

  return { preparer, approver, fundId, vehicles, commitments: commitmentIds };
}

export async function createPosition(pool: pg.Pool, actor: string, commitmentId: string, vehicleId: string) {
  return withActor(pool, actor, async (c) =>
    (await c.query<{ id: string }>(
      'INSERT INTO position (commitment_id, vehicle_id) VALUES ($1, $2) RETURNING id', [commitmentId, vehicleId],
    )).rows[0]!.id);
}

export interface LineInput {
  accountId: string;
  amountCents: bigint;
  positionId?: string;
}

/** Posts one journal with its lines in a single transaction. Throws (and writes nothing) if any rule fails. */
export async function postJournal(
  pool: pg.Pool,
  args: {
    actor: string;
    vehicleId: string;
    periodId: string;
    date: string;
    preparedBy: string;
    approvedBy: string;
    lines: LineInput[];
    sourceType?: string;
    reversesJournalId?: string;
    reason?: string;
  },
): Promise<string> {
  return withActor(pool, args.actor, async (c) => {
    const jid = (await c.query<{ id: string }>(
      `INSERT INTO journal (vehicle_id, period_id, journal_date, description, source_type,
                            prepared_by, approved_by, reverses_journal_id, reason)
       VALUES ($1, $2, $3, 'test journal', $4, $5, $6, $7, $8) RETURNING id`,
      [args.vehicleId, args.periodId, args.date, args.sourceType ?? 'manual', args.preparedBy, args.approvedBy,
        args.reversesJournalId ?? null, args.reason ?? null],
    )).rows[0]!.id;
    for (const l of args.lines) {
      await c.query(
        'INSERT INTO journal_line (journal_id, account_id, position_id, amount_cents) VALUES ($1, $2, $3, $4)',
        [jid, l.accountId, l.positionId ?? null, l.amountCents.toString()],
      );
    }
    return jid;
  });
}
