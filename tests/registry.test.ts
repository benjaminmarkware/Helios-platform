import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withActor } from '../src/db/actor.js';
import { approveChange, proposeChange, rejectChange, RegistryError, type Change } from '../src/registry/changes.js';
import { createTestFund, createUser, makePool, viaRegistry, type TestFund } from './helpers.js';
import { STANDARD_CHART } from '../src/ledger/chart.js';

let pool: pg.Pool;
let f: TestFund;
let third: string; // a third person, for tests that need someone other than preparer and approver

beforeAll(async () => {
  pool = makePool();
  f = await createTestFund(pool);
  third = await createUser(pool, 'third');
});
afterAll(async () => pool.end());

const bank = { accountName: 'Investor Q Pty Ltd', bsb: '062-000', accountNumber: '12345678' };

async function newInvestor(kycStatus: 'pending' | 'approved' = 'approved') {
  const { entityIds } = await viaRegistry<{ entityIds: string[] }>(pool, f.preparer, f.approver, {
    kind: 'create_investor', name: 'Investor Q', entities: [{ legalName: 'Investor Q Pty Ltd', kycStatus, bank }],
  });
  return entityIds[0]!;
}

const entity = async (id: string) =>
  (await pool.query('SELECT * FROM investor_entity WHERE id = $1', [id])).rows[0];

describe('maker-checker on the registry', () => {
  it('nothing happens until a different person approves', async () => {
    const id = await proposeChange(pool, { actor: f.preparer, change: { kind: 'create_client', name: 'Pending GP' } });
    expect((await pool.query("SELECT count(*) AS n FROM client WHERE name = 'Pending GP'")).rows[0].n).toBe(0n);
    await expect(approveChange(pool, { actor: f.preparer, changeId: id })).rejects.toThrow(RegistryError);
    await expect(approveChange(pool, { actor: f.preparer, changeId: id })).rejects.toThrow('someone else must approve');
    await approveChange(pool, { actor: f.approver, changeId: id });
    expect((await pool.query("SELECT count(*) AS n FROM client WHERE name = 'Pending GP'")).rows[0].n).toBe(1n);
  });

  it('a decision is final: an approved change cannot be approved or rejected again', async () => {
    const id = await proposeChange(pool, { actor: f.preparer, change: { kind: 'create_client', name: 'Once GP' } });
    await approveChange(pool, { actor: f.approver, changeId: id });
    await expect(approveChange(pool, { actor: third, changeId: id })).rejects.toThrow('already been approved');
    await expect(rejectChange(pool, { actor: third, changeId: id, reason: 'x' })).rejects.toThrow('already been approved');
  });

  it('a rejection needs a reason and applies nothing', async () => {
    const id = await proposeChange(pool, { actor: f.preparer, change: { kind: 'create_client', name: 'Rejected GP' } });
    await expect(rejectChange(pool, { actor: f.approver, changeId: id, reason: ' ' })).rejects.toThrow('needs a reason');
    await rejectChange(pool, { actor: f.approver, changeId: id, reason: 'Duplicate of existing client' });
    expect((await pool.query("SELECT count(*) AS n FROM client WHERE name = 'Rejected GP'")).rows[0].n).toBe(0n);
  });

  it('the content of a prepared change cannot be edited', async () => {
    const id = await proposeChange(pool, { actor: f.preparer, change: { kind: 'create_client', name: 'Original GP' } });
    await expect(withActor(pool, f.preparer, (c) =>
      c.query(`UPDATE change_request SET payload = '{"kind":"create_client","name":"Swapped GP"}' WHERE id = $1`, [id]),
    )).rejects.toThrow(/cannot be edited/);
  });

  it('if applying fails, the approval is rolled back too', async () => {
    const change: Change = {
      kind: 'create_commitment', fundId: f.fundId, investorEntityId: await newInvestor('pending'),
      amount: '1000000', closeDate: '2026-10-01',
    };
    const id = await proposeChange(pool, { actor: f.preparer, change });
    await expect(approveChange(pool, { actor: f.approver, changeId: id })).rejects.toThrow(/KYC is not approved/);
    const cr = (await pool.query('SELECT status, applied_at FROM change_request WHERE id = $1', [id])).rows[0];
    expect(cr).toEqual({ status: 'pending', applied_at: null });
  });

  it('the database refuses registry writes made outside an approved change, even by the approver', async () => {
    await expect(withActor(pool, f.approver, (c) =>
      c.query("UPDATE investor_entity SET kyc_status = 'approved' WHERE id IS NOT NULL"),
    )).rejects.toThrow(/need an approved change request/);
    await expect(withActor(pool, f.approver, (c) => c.query('DELETE FROM fund WHERE id = $1', [f.fundId])))
      .rejects.toThrow(/cannot be deleted/);
  });

  it('every change request is in the audit log with who prepared and who decided', async () => {
    const id = await proposeChange(pool, { actor: f.preparer, change: { kind: 'create_client', name: 'Audited GP' } });
    await approveChange(pool, { actor: f.approver, changeId: id });
    const { rows } = await pool.query(
      "SELECT actor_id, action FROM audit_event WHERE table_name = 'change_request' AND row_id = $1 ORDER BY id", [id]);
    expect(rows[0]).toEqual({ actor_id: f.preparer, action: 'insert' });
    expect(rows.slice(1).every((r) => r.actor_id === f.approver)).toBe(true);
  });
});

describe('fund set-up', () => {
  it('creates the fund, its vehicles, a full chart of accounts and an open first period per vehicle', async () => {
    const accounts = await pool.query(
      'SELECT count(*) AS n FROM account WHERE vehicle_id = ANY($1)', [[f.vehicles.LP.id, f.vehicles.TA.id, f.vehicles.TB.id]]);
    expect(accounts.rows[0].n).toBe(BigInt(STANDARD_CHART.length * 3)); // the full standard chart for each of 3 vehicles
    const periods = await pool.query(
      "SELECT count(*) AS n FROM period WHERE status = 'open' AND vehicle_id = ANY($1)",
      [[f.vehicles.LP.id, f.vehicles.TA.id, f.vehicles.TB.id]]);
    expect(periods.rows[0].n).toBe(3n);
  });

  it('refuses a fund with duplicate vehicle codes before it is even saved', async () => {
    await expect(proposeChange(pool, {
      actor: f.preparer,
      change: {
        kind: 'create_fund', clientId: 'x', name: 'Dup', firstPeriod: { startDate: '2026-10-01', endDate: '2026-12-31' },
        vehicles: [
          { code: 'LP', name: 'A', vehicleType: 'limited_partnership', accountingBasis: 'capital_account' },
          { code: 'LP', name: 'B', vehicleType: 'unit_trust', accountingBasis: 'capital_account' },
        ],
      },
    })).rejects.toThrow('Vehicle codes must be unique');
  });
});

describe('investors, KYC and commitments', () => {
  it('a commitment is recorded exactly in cents, with preparer and approver', async () => {
    const { commitmentId } = await viaRegistry<{ commitmentId: string }>(pool, f.preparer, f.approver, {
      kind: 'create_commitment', fundId: f.fundId, investorEntityId: await newInvestor(),
      amount: '12,345,678.91', closeDate: '2026-10-01',
    });
    const c = (await pool.query('SELECT * FROM commitment WHERE id = $1', [commitmentId])).rows[0];
    expect(c.amount_cents).toBe(1_234_567_891n);
    expect(c.status).toBe('active');
    expect([c.prepared_by, c.approved_by]).toEqual([f.preparer, f.approver]);
  });

  it('refuses amounts with fractions of a cent', async () => {
    await expect(proposeChange(pool, {
      actor: f.preparer,
      change: { kind: 'create_commitment', fundId: f.fundId, investorEntityId: 'x', amount: '100.005', closeDate: '2026-10-01' },
    })).rejects.toThrow('Not a valid dollar amount');
  });

  it('a commitment only becomes active once KYC is approved', async () => {
    const ent = await newInvestor('pending');
    const commit = () => viaRegistry(pool, f.preparer, f.approver, {
      kind: 'create_commitment', fundId: f.fundId, investorEntityId: ent, amount: '500000', closeDate: '2026-10-01',
    });
    await expect(commit()).rejects.toThrow(/KYC is not approved/);
    await viaRegistry(pool, f.preparer, f.approver, { kind: 'update_investor_entity', investorEntityId: ent, kycStatus: 'approved' });
    await commit();
  });
});

describe('banking', () => {
  it('bank details are verified by the approver, with a method, and any change clears verification', async () => {
    const ent = await newInvestor();
    expect((await entity(ent)).banking_verified).toBe(false);

    await viaRegistry(pool, f.preparer, f.approver, { kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback' });
    const verified = await entity(ent);
    expect([verified.banking_verified, verified.banking_verified_by, verified.banking_verification_method])
      .toEqual([true, f.approver, 'phone_callback']);

    await viaRegistry(pool, f.preparer, f.approver, {
      kind: 'update_investor_entity', investorEntityId: ent, bank: { ...bank, accountNumber: '87654321' },
    });
    const changed = await entity(ent);
    expect([changed.banking_verified, changed.banking_verified_by, changed.bank_account_number])
      .toEqual([false, null, '87654321']);
  });

  it('a verification is pinned to the account on file when requested: if the details change before approval, it is refused', async () => {
    const ent = await newInvestor();
    // Pat asks for the current account to be verified; meanwhile the account is changed to a different one.
    const verify = await proposeChange(pool, { actor: f.preparer, change: { kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback' } });
    const summary = (await pool.query('SELECT summary FROM change_request WHERE id = $1', [verify])).rows[0].summary;
    expect(summary).toContain(`BSB ${bank.bsb}, account ${bank.accountNumber}`);
    await viaRegistry(pool, f.preparer, f.approver, {
      kind: 'update_investor_entity', investorEntityId: ent, bank: { ...bank, accountNumber: '55554444' },
    });
    // Approving the old request must not verify the new, unchecked account.
    await expect(approveChange(pool, { actor: f.approver, changeId: verify }))
      .rejects.toThrow(`changed since this verification was requested (it was for BSB ${bank.bsb}, account ${bank.accountNumber})`);
    expect((await entity(ent)).banking_verified).toBe(false);
    // A verification request cannot name its own account: the registry's details are always used.
    const forged = await proposeChange(pool, { actor: f.preparer, change: {
      kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback', expected: { ...bank, accountNumber: '99999999' } } });
    const payload = (await pool.query('SELECT payload FROM change_request WHERE id = $1', [forged])).rows[0].payload;
    expect(payload.expected.accountNumber).toBe('55554444');
  });

  it('cannot verify bank details that are not on file', async () => {
    const { entityIds } = await viaRegistry<{ entityIds: string[] }>(pool, f.preparer, f.approver, {
      kind: 'create_investor', name: 'No Bank', entities: [{ legalName: 'No Bank Pty Ltd' }],
    });
    await expect(viaRegistry(pool, f.preparer, f.approver, {
      kind: 'verify_banking', investorEntityId: entityIds[0]!, method: 'signed_form',
    })).rejects.toThrow('no bank details on file');
  });

  it('refuses malformed BSBs and account numbers', async () => {
    await expect(viaRegistry(pool, f.preparer, f.approver, {
      kind: 'create_investor', name: 'Bad Bank',
      entities: [{ legalName: 'Bad Bank Pty Ltd', bank: { accountName: 'x', bsb: '06200', accountNumber: '12' } }],
    })).rejects.toThrow(/bsb_check|bank_account_number_check/);
  });
});

describe('standard accounts for older vehicles', () => {
  it('adds only the accounts a vehicle is missing, through an approved change', async () => {
    const pool = makePool();
    try {
      const g = await createTestFund(pool, []);
      // Simulate a vehicle created before the fee accounts existed (test-only: bypass triggers as the database superuser).
      const c0 = await pool.connect();
      await c0.query("SET session_replication_role = replica");
      await c0.query("DELETE FROM account WHERE vehicle_id = $1 AND role IN ('gst_receivable', 'management_fee_offsets', 'non_recoverable_gst')", [g.vehicles.LP.id]);
      await c0.query("SET session_replication_role = DEFAULT");
      c0.release();
      const added = await viaRegistry<{ accountsAdded: string[] }>(pool, g.preparer, g.approver, { kind: 'add_standard_accounts', fundId: g.fundId });
      expect(added.accountsAdded).toEqual(['LP: 1160 GST receivable', 'LP: 5010 Management fee offsets', 'LP: 5020 Non-recoverable GST on management fees']);
      const again = await viaRegistry<{ accountsAdded: string[] }>(pool, g.preparer, g.approver, { kind: 'add_standard_accounts', fundId: g.fundId });
      expect(again.accountsAdded).toEqual([]);
      // ...and that account writes outside an approved change are refused.
      await expect(withActor(pool, g.approver, (c) => c.query(
        "INSERT INTO account (vehicle_id, code, name, account_type, role) VALUES ($1, '9999', 'Rogue', 'asset', 'rogue')", [g.vehicles.LP.id])))
        .rejects.toThrow(/approved change request/);
    } finally {
      await pool.end();
    }
  });
});
