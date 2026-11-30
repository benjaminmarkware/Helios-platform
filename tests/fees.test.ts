import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { withActor } from '../src/db/actor.js';
import { approveOffsettableFee, feeTermsAt, parseBp, parsePpm, recordOffsettableFee, rejectOffsettableFee } from '../src/fees/terms.js';
import { approveChange, proposeChange, type Change } from '../src/registry/changes.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from './helpers.js';

describe('fee rates are exact integers', () => {
  it('reads percentages exactly: rates in parts per million, credit and offset percentages in basis points', () => {
    expect([parsePpm('2'), parsePpm('2.00'), parsePpm('1.875'), parsePpm('0'), parsePpm('1.0625')]).toEqual([20000, 20000, 18750, 0, 10625]);
    expect([parseBp('75'), parseBp('100'), parseBp('87.5'), parseBp('0')]).toEqual([7500, 10000, 8750, 0]);
    expect(() => parsePpm('2.00001')).toThrow(/at most 4 decimal places/);
    expect(() => parsePpm('101')).toThrow(/between 0% and 100%/);
    expect(() => parseBp('75.125')).toThrow(/at most 2 decimal places/);
    expect(() => parseBp('-1')).toThrow(/not a valid percentage/);
  });
});

describe('fee terms and fee offsets', () => {
  let pool: pg.Pool;
  let f: TestFund;
  const terms = (over: Partial<Extract<Change, { kind: 'set_fee_terms' }>> = {}): Change => ({
    kind: 'set_fee_terms', fundId: f.fundId, effectiveFrom: '2026-10-01', rateInvestmentPeriod: '2.00',
    investmentPeriodEnd: '2027-03-31', defaultFeeVehicleId: f.vehicles.LP.id, offsetPercent: { monitoring: '50' }, ...over,
  });
  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, [{ investor: 'P', amountCents: 250_000_00n }]);
  });
  afterAll(async () => pool.end());

  it('fee terms are set through the registry; unset items take the agreed defaults', async () => {
    expect(await feeTermsAt(pool, f.fundId, '2026-10-01')).toBeNull();
    await viaRegistry(pool, f.preparer, f.approver, terms());
    const t = (await feeTermsAt(pool, f.fundId, '2026-11-15'))!;
    expect(t).toMatchObject({
      effectiveFrom: '2026-10-01', rateInvestmentPeriodPpm: 20000, ratePostPeriodPpm: 20000, investmentPeriodEnd: '2027-03-31',
      defaultFeeVehicleId: f.vehicles.LP.id, ritcBp: 7500,
      offsetBp: { transaction: 10000, monitoring: 5000, director: 10000, break: 10000, other: 10000 },
      preparedBy: f.preparer, approvedBy: f.approver,
    });
  });

  it('a change applies from a later quarter start; earlier terms are kept as they were', async () => {
    await viaRegistry(pool, f.preparer, f.approver, terms({ effectiveFrom: '2027-04-01', ratePostInvestmentPeriod: '1.5' }));
    expect((await feeTermsAt(pool, f.fundId, '2027-03-31'))!.ratePostPeriodPpm).toBe(20000);
    expect((await feeTermsAt(pool, f.fundId, '2027-04-01'))!.ratePostPeriodPpm).toBe(15000);
    expect((await feeTermsAt(pool, f.fundId, '2030-01-01'))!.ratePostPeriodPpm).toBe(15000);
  });

  it('refuses terms that do not start a quarter, impossible rates, and a vehicle from another fund', async () => {
    await expect(proposeChange(pool, { actor: f.preparer, change: terms({ effectiveFrom: '2026-11-01' }) }))
      .rejects.toThrow('Fee terms must take effect from the start of a quarter');
    await expect(proposeChange(pool, { actor: f.preparer, change: terms({ rateInvestmentPeriod: '2.123456' }) }))
      .rejects.toThrow(/at most 4 decimal places/);
    await expect(proposeChange(pool, { actor: f.preparer, change: terms({ ritcPercent: '120' }) }))
      .rejects.toThrow(/between 0% and 100%/);
    const other = await createTestFund(pool, [{ investor: 'Q', amountCents: 100_00n }]);
    const id = await proposeChange(pool, { actor: f.preparer, change: terms({ effectiveFrom: '2027-07-01', defaultFeeVehicleId: other.vehicles.LP.id }) });
    await expect(approveChange(pool, { actor: f.approver, changeId: id })).rejects.toThrow("must be one of this fund's vehicles");
  });

  it('fee terms cannot be written, edited or deleted outside an approved change, even by the approver', async () => {
    const write = (sql: string) => withActor(pool, f.approver, (c) => c.query(sql, [f.fundId]));
    await expect(write('UPDATE fund_fee_terms SET rate_investment_period_ppm = 0 WHERE fund_id = $1')).rejects.toThrow(/approved change request/);
    await expect(write('DELETE FROM fund_fee_terms WHERE fund_id = $1')).rejects.toThrow(/cannot be deleted/);
  });

  describe('offsettable fees', () => {
    const record = (over: Partial<Parameters<typeof recordOffsettableFee>[1]> = {}) => recordOffsettableFee(pool, {
      actor: f.preparer, fundId: f.fundId, vehicleId: f.vehicles.TA.id, receivedDate: '2026-12-15',
      company: 'Example Co One', feeType: 'transaction', amountCents: 50_000_00n, ...over,
    });
    const row = async (id: string) => (await pool.query(
      'SELECT status, offset_bp, offset_cents::text, decided_by, rejection_reason FROM offsettable_fee WHERE id = $1', [id])).rows[0];

    it('the offset is fixed when recorded, at the percentage for that fee type in force on the date received', async () => {
      const full = await record();
      expect(await row(full)).toMatchObject({ status: 'requested', offset_bp: 10000, offset_cents: '5000000' });
      const half = await record({ vehicleId: f.vehicles.LP.id, feeType: 'monitoring', company: 'Example Co Two', amountCents: 333_33n });
      expect(await row(half)).toMatchObject({ offset_bp: 5000, offset_cents: '16667' }); // 166.665 rounds half-up to 166.67
    });

    it('needs a second person to approve; a rejection needs a reason; a decision is final', async () => {
      const id = await record({ company: 'Example Co Three', feeType: 'director', amountCents: 12_000_00n });
      await expect(approveOffsettableFee(pool, { actor: f.preparer, feeId: id })).rejects.toThrow('someone else must approve');
      await expect(rejectOffsettableFee(pool, { actor: f.approver, feeId: id, reason: ' ' })).rejects.toThrow('needs a reason');
      await approveOffsettableFee(pool, { actor: f.approver, feeId: id });
      expect(await row(id)).toMatchObject({ status: 'approved', decided_by: f.approver });
      await expect(rejectOffsettableFee(pool, { actor: f.approver, feeId: id, reason: 'Oops' })).rejects.toThrow('already been approved');
      const other = await record({ company: 'Wrong Co' });
      await rejectOffsettableFee(pool, { actor: f.approver, feeId: other, reason: 'Recorded against the wrong company' });
      expect(await row(other)).toMatchObject({ status: 'rejected', rejection_reason: 'Recorded against the wrong company' });
    });

    it('refuses a fee before the fund has fee terms, for another fund\'s vehicle, or that is not positive', async () => {
      const g = await createTestFund(pool, [{ investor: 'R', amountCents: 100_00n }]);
      await expect(recordOffsettableFee(pool, { actor: g.preparer, fundId: g.fundId, vehicleId: g.vehicles.LP.id, receivedDate: '2026-12-01',
        company: 'X', feeType: 'transaction', amountCents: 1_00n })).rejects.toThrow('has no management fee terms in force on 01/12/2026');
      await expect(record({ receivedDate: '2026-09-30' })).rejects.toThrow('no management fee terms in force on 30/09/2026');
      await expect(record({ vehicleId: g.vehicles.LP.id })).rejects.toThrow('vehicle must belong to this fund');
      await expect(record({ amountCents: 0n })).rejects.toThrow('must be more than $0.00');
    });

    it('a recorded fee cannot be edited or deleted', async () => {
      const id = await record({ company: 'Edit Co' });
      const run = (sql: string) => withActor(pool, f.approver, (c) => c.query(sql, [id]));
      await expect(run('UPDATE offsettable_fee SET amount_cents = 1 WHERE id = $1')).rejects.toThrow(/cannot be edited/);
      await expect(run('DELETE FROM offsettable_fee WHERE id = $1')).rejects.toThrow();
    });
  });
});
