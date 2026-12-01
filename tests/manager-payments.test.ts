import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { postCapitalCall } from '../src/engines/post-call.js';
import { approveReceipts, callLinesOutstanding, recordReceipts } from '../src/engines/receipts.js';
import { approve, createDraft, submitForApproval } from '../src/events/fund-events.js';
import {
  approveManagerPayment, managerOwesBack, managerPaymentReview, paymentPreview, rejectManagerPayment, requestManagerPayment,
} from '../src/fees/manager-payments.js';
import { approveFeeRun, approveFeeRunReversal, prepareFeeRun, rejectFeeRunReversal, requestFeeRunReversal } from '../src/fees/run.js';
import { approveOffsettableFee, recordOffsettableFee } from '../src/fees/terms.js';
import { trialBalance } from '../src/ledger/balances.js';
import { createPeriod } from '../src/ledger/periods.js';
import { approveChange, proposeChange } from '../src/registry/changes.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from './helpers.js';

describe('the manager, paying the manager, and reversing a fee run', () => {
  let pool: pg.Pool;
  let f: TestFund;
  let managerId: string;
  const bank = { accountName: 'Test Manager Pty Ltd', bsb: '062-000', accountNumber: '44445555' };
  const reg = <T = Record<string, unknown>>(change: Parameters<typeof viaRegistry>[3]) => viaRegistry<T>(pool, f.preparer, f.approver, change);
  const lp = () => f.vehicles.LP;
  const balance = async (role: string, asAt = '2027-03-31') => (await trialBalance(pool, lp().id, asAt)).rows.find((r) => r.role === role)?.balanceCents ?? 0n;
  const feeRun = async (quarterStart: string) => {
    const runId = await prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart });
    await approveFeeRun(pool, { actor: f.approver, runId });
    return runId;
  };
  const pay = async (feeRunIds: string[], paymentDate = '2026-12-20') => {
    const id = await requestManagerPayment(pool, { actor: f.preparer, fundId: f.fundId, feeRunIds, paymentDate });
    await approveManagerPayment(pool, { actor: f.approver, paymentId: id, reviewedFingerprint: (await managerPaymentReview(pool, id)).fingerprint });
    return id;
  };

  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, [{ investor: 'P', amountCents: 1_000_000_00n }]);
    await createPeriod(pool, { actor: f.preparer, vehicleId: lp().id, startDate: '2027-01-01', endDate: '2027-03-31' });
    await reg({ kind: 'set_fee_terms', fundId: f.fundId, effectiveFrom: '2026-10-01', rateInvestmentPeriod: '2', investmentPeriodEnd: '2030-09-30',
      defaultFeeVehicleId: lp().id });
    // Cash in the LP: a call that pre-funds fees for several quarters, received in full.
    const call = await createDraft(pool, { actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2026-11-01',
      components: [{ vehicleId: lp().id, amounts: [{ purpose: 'management_fee', amountCents: 8_000_00n }] }] });
    await submitForApproval(pool, { actor: f.preparer, eventId: call });
    await approve(pool, { actor: f.approver, eventId: call });
    await postCapitalCall(pool, { actor: f.approver, eventId: call });
    const lines = await callLinesOutstanding(pool, call);
    const batch = await recordReceipts(pool, { actor: f.preparer, receipts: lines.map((l) => ({ investorLineId: l.investorLineId, amountCents: l.outstandingCents, receivedDate: '2026-11-10' })) });
    await approveReceipts(pool, { actor: f.approver, batchId: batch });
  });
  afterAll(async () => pool.end());

  it('the manager is registry data; its bank details are verified against the account checked, and a change clears verification', async () => {
    ({ managerId } = await reg<{ managerId: string }>({ kind: 'create_manager', legalName: 'Test Manager Pty Ltd', bank }));
    await reg({ kind: 'set_fund_manager', fundId: f.fundId, managerId });
    const verify = await proposeChange(pool, { actor: f.preparer, change: { kind: 'verify_manager_banking', managerId, method: 'phone_callback' } });
    expect((await pool.query('SELECT summary FROM change_request WHERE id = $1', [verify])).rows[0].summary).toContain('BSB 062-000, account 44445555');
    await approveChange(pool, { actor: f.approver, changeId: verify });
    expect((await pool.query('SELECT banking_verified FROM manager WHERE id = $1', [managerId])).rows[0].banking_verified).toBe(true);
    await expect(proposeChange(pool, { actor: f.preparer, change: { kind: 'create_manager', legalName: 'X', bank: { ...bank, bsb: '12' } } }))
      .rejects.toThrow('not a valid BSB');
  });

  it('pays what a fee run says each vehicle owes, from vehicle cash, to the verified account, approved as reviewed', async () => {
    const q1 = await feeRun('2026-10-01');                                  // $5,000 fee + $500 GST owed by the LP
    const preview = await paymentPreview(pool, f.fundId, [q1], '2026-12-20');
    expect(preview.items.map((i) => [i.code, i.dueCents, i.cashAtBankCents, i.cashShort])).toEqual([['LP', 5_500_00n, 8_000_00n, false]]);
    const paymentId = await pay([q1]);
    expect(await balance('management_fee_payable', '2026-12-31')).toBe(0n);
    expect(await balance('cash', '2026-12-31')).toBe(2_500_00n);
    const paid = (await pool.query('SELECT status, paid_bsb, paid_bank_account_number FROM manager_payment WHERE id = $1', [paymentId])).rows[0];
    expect(paid).toEqual({ status: 'paid', paid_bsb: '062-000', paid_bank_account_number: '44445555' });
    // A fee run is paid once.
    await expect(requestManagerPayment(pool, { actor: f.preparer, fundId: f.fundId, feeRunIds: [q1], paymentDate: '2026-12-21' }))
      .rejects.toThrow('Nothing is due to the manager');
  });

  it('refuses unverified bank details and anything that changed since review; a rejection frees the fee run', async () => {
    const q2 = await feeRun('2027-01-01');
    // Short of cash: the review says so but does not refuse ($2,500 in the LP; $5,500 due).
    expect((await paymentPreview(pool, f.fundId, [q2], '2027-01-05')).items[0]).toMatchObject({ dueCents: 5_500_00n, cashShort: true });
    const first = await requestManagerPayment(pool, { actor: f.preparer, fundId: f.fundId, feeRunIds: [q2], paymentDate: '2027-01-05' });
    const reviewed = (await managerPaymentReview(pool, first)).fingerprint;
    await reg({ kind: 'update_manager', managerId, bank: { ...bank, accountNumber: '66667777' } });   // clears verification
    await expect(approveManagerPayment(pool, { actor: f.approver, paymentId: first, reviewedFingerprint: reviewed }))
      .rejects.toThrow('not verified');
    const v = await proposeChange(pool, { actor: f.preparer, change: { kind: 'verify_manager_banking', managerId, method: 'phone_callback' } });
    await approveChange(pool, { actor: f.approver, changeId: v });
    await expect(approveManagerPayment(pool, { actor: f.approver, paymentId: first, reviewedFingerprint: reviewed }))
      .rejects.toThrow('changed since you reviewed this payment');
    await expect(approveManagerPayment(pool, { actor: f.preparer, paymentId: first, reviewedFingerprint: reviewed })).rejects.toThrow('someone else');
    await rejectManagerPayment(pool, { actor: f.approver, paymentId: first, reason: 'Account changed; re-review' });
    // The run can be paid again, and this time it goes to the newly verified account.
    const second = await pay([q2], '2027-01-06');
    expect((await pool.query('SELECT paid_bank_account_number FROM manager_payment WHERE id = $1', [second])).rows[0].paid_bank_account_number).toBe('66667777');
  });

  it('only the latest fee run can be reversed, with a reason and a second person; reversing releases the quarter and its offsets', async () => {
    const runs = (await pool.query<{ id: string; quarter_start: string }>(
      "SELECT id, to_char(quarter_start, 'YYYY-MM-DD') AS quarter_start FROM fee_run WHERE fund_id = $1 AND status = 'approved' ORDER BY quarter_start", [f.fundId])).rows;
    const [q1, q2] = runs as unknown as [{ id: string }, { id: string }];
    await expect(requestFeeRunReversal(pool, { actor: f.preparer, runId: q1.id, reason: 'Test' })).rejects.toThrow('Only the latest fee run');
    await expect(requestFeeRunReversal(pool, { actor: f.preparer, runId: q2.id, reason: ' ' })).rejects.toThrow('needs a reason');
    const rejected = await requestFeeRunReversal(pool, { actor: f.preparer, runId: q2.id, reason: 'Test' });
    await rejectFeeRunReversal(pool, { actor: f.approver, reversalId: rejected, reason: 'Not needed' });

    // A fee the manager received in December is recorded late; Q2 must be re-run to apply it.
    await approveOffsettableFee(pool, { actor: f.approver, feeId: await recordOffsettableFee(pool, {
      actor: f.preparer, fundId: f.fundId, vehicleId: lp().id, receivedDate: '2026-12-15', company: 'Example Co', feeType: 'transaction', amountCents: 1_000_00n }) });
    const rev = await requestFeeRunReversal(pool, { actor: f.preparer, runId: q2.id, reason: 'Transaction fee received in December recorded late' });
    await expect(approveFeeRunReversal(pool, { actor: f.preparer, reversalId: rev })).rejects.toThrow('someone else');
    await approveFeeRunReversal(pool, { actor: f.approver, reversalId: rev });
    expect((await pool.query('SELECT status FROM fee_run WHERE id = $1', [q2.id])).rows[0].status).toBe('reversed');
    // The reversal mirrors the fee journal; the manager was already paid $5,500 for Q2, so they now owe it back.
    expect(await balance('management_fees', '2027-01-01')).toBe(5_000_00n);   // Q1 only
    expect(await balance('management_fee_payable')).toBe(5_500_00n);   // debit: the manager owes the fund
    expect(await managerOwesBack(pool, f.fundId)).toEqual([{ code: 'LP', quarterStart: '2027-01-01', cents: 5_500_00n }]);

    // Re-run Q2: $5,000 − $1,000 offset = $4,000 + $400 GST = $4,400; the $5,500 already paid covers it, so
    // nothing is due and the manager owes back $1,100.
    const rerun = await feeRun('2027-01-01');
    await expect(requestManagerPayment(pool, { actor: f.preparer, fundId: f.fundId, feeRunIds: [rerun], paymentDate: '2027-02-01' }))
      .rejects.toThrow('Nothing is due to the manager');
    expect(await managerOwesBack(pool, f.fundId)).toEqual([{ code: 'LP', quarterStart: '2027-01-01', cents: 1_100_00n }]);
    expect(await balance('management_fee_payable')).toBe(1_100_00n);
  });

  it('refuses to reverse a run that is in a payment awaiting approval', async () => {
    const g = await createTestFund(pool, [{ investor: 'R', amountCents: 400_000_00n }]);
    const regG = (change: Parameters<typeof viaRegistry>[3]) => viaRegistry(pool, g.preparer, g.approver, change);
    await regG({ kind: 'set_fee_terms', fundId: g.fundId, effectiveFrom: '2026-10-01', rateInvestmentPeriod: '2', investmentPeriodEnd: '2030-09-30', defaultFeeVehicleId: g.vehicles.LP.id });
    const runId = await prepareFeeRun(pool, { actor: g.preparer, fundId: g.fundId, quarterStart: '2026-10-01' });
    await approveFeeRun(pool, { actor: g.approver, runId });
    await expect(requestManagerPayment(pool, { actor: g.preparer, fundId: g.fundId, feeRunIds: [runId], paymentDate: '2026-12-01' }))
      .rejects.toThrow('This fund has no manager yet');
    const { managerId: m } = await viaRegistry<{ managerId: string }>(pool, g.preparer, g.approver, { kind: 'create_manager', legalName: 'Other Manager', bank });
    await regG({ kind: 'set_fund_manager', fundId: g.fundId, managerId: m });
    await requestManagerPayment(pool, { actor: g.preparer, fundId: g.fundId, feeRunIds: [runId], paymentDate: '2026-12-01' });
    await expect(requestFeeRunReversal(pool, { actor: g.preparer, runId, reason: 'Test' })).rejects.toThrow('awaiting approval');
  });
});
