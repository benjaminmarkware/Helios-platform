import pg from 'pg';
import { withActor } from '../src/db/actor.js';
import { createStandardChart, type AccountRole } from '../src/ledger/chart.js';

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
export async function createTestFund(
  pool: pg.Pool,
  commitments: Array<{ investor: string; amountCents: bigint }> = [],
): Promise<TestFund> {
  const preparer = await createUser(pool, 'preparer');
  const approver = await createUser(pool, 'approver');

  return withActor(pool, preparer, async (c) => {
    const client = (await c.query<{ id: string }>(
      "INSERT INTO client (name) VALUES ('Test GP') RETURNING id")).rows[0]!.id;
    const fundId = (await c.query<{ id: string }>(
      "INSERT INTO fund (client_id, name, is_test) VALUES ($1, 'Test Fund I', true) RETURNING id", [client],
    )).rows[0]!.id;

    const vehicles = {} as TestFund['vehicles'];
    for (const [code, name, type] of [
      ['LP', 'Test Fund I LP', 'limited_partnership'],
      ['TA', 'Test Fund I Trust A', 'unit_trust'],
      ['TB', 'Test Fund I Trust B', 'unit_trust'],
    ] as const) {
      const vid = (await c.query<{ id: string }>(
        `INSERT INTO vehicle (fund_id, code, name, vehicle_type, accounting_basis)
         VALUES ($1, $2, $3, $4, 'capital_account') RETURNING id`, [fundId, code, name, type],
      )).rows[0]!.id;
      const accounts = await createStandardChart(c, vid);
      const periodId = (await c.query<{ id: string }>(
        `INSERT INTO period (vehicle_id, start_date, end_date) VALUES ($1, '2026-10-01', '2026-12-31') RETURNING id`,
        [vid],
      )).rows[0]!.id;
      vehicles[code] = { id: vid, periodId, accounts };
    }

    const commitmentIds: Record<string, string> = {};
    for (const { investor, amountCents } of commitments) {
      const inv = (await c.query<{ id: string }>(
        'INSERT INTO investor (name) VALUES ($1) RETURNING id', [`Investor ${investor}`])).rows[0]!.id;
      const ent = (await c.query<{ id: string }>(
        `INSERT INTO investor_entity (investor_id, legal_name, kyc_status, banking_verified)
         VALUES ($1, $2, 'approved', true) RETURNING id`, [inv, `Investor ${investor} Pty Ltd`])).rows[0]!.id;
      commitmentIds[investor] = (await c.query<{ id: string }>(
        `INSERT INTO commitment (fund_id, investor_entity_id, amount_cents, close_date, status, prepared_by, approved_by)
         VALUES ($1, $2, $3, '2026-10-01', 'active', $4, $5) RETURNING id`,
        [fundId, ent, amountCents.toString(), preparer, approver],
      )).rows[0]!.id;
    }

    return { preparer, approver, fundId, vehicles, commitments: commitmentIds };
  });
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
