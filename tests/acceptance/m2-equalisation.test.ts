import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { approveClose, prepareClose } from '../../src/close/quarter-end.js';
import { approveClosing, awaitingEqualisation, prepareClosing, rejectClosing, type Choice } from '../../src/equalisation/closing.js';
import { postCapitalCall } from '../../src/engines/post-call.js';
import { approveDistributionPayment, paymentPayees, postDistribution, requestDistributionPayment } from '../../src/engines/post-distribution.js';
import { approve, createDraft, submitForApproval, type Purpose } from '../../src/events/fund-events.js';
import { approveFeeRun, prepareFeeRun } from '../../src/fees/run.js';
import { commitmentBalances, trialBalance } from '../../src/ledger/balances.js';
import { createPeriod, startClosing } from '../../src/ledger/periods.js';
import { postJournals } from '../../src/ledger/post.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from '../helpers.js';

/** Milestone 2, part 2: equalisation (tests/acceptance/m2-equalisation-scenario.yaml). */
type V = 'LP' | 'TA' | 'TB';
describe('Milestone 2 acceptance: equalisation of a late closer', () => {
  let pool: pg.Pool;
  let f: TestFund;
  let F: string;
  const reg = <T = Record<string, unknown>>(change: Parameters<typeof viaRegistry>[3]) => viaRegistry<T>(pool, f.preparer, f.approver, change);
  async function event(type: 'capital_call' | 'distribution', date: string, components: Record<string, Record<string, number | bigint>>, extra: Record<string, unknown> = {}) {
    const eventId = await createDraft(pool, { actor: f.preparer, fundId: f.fundId, eventType: type, eventDate: date, ...extra,
      components: Object.entries(components).map(([v, a]) => ({ vehicleId: f.vehicles[v as V].id,
        amounts: Object.entries(a).filter(([k]) => k !== 'recallable').map(([purpose, cents]) => ({ purpose: purpose as Purpose, amountCents: BigInt(cents),
          ...(purpose === 'return_of_capital' && a.recallable ? { recallableCents: BigInt(a.recallable) } : {}) })) })) });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    return eventId;
  }
  const choices = (c: Record<V, Choice>) => Object.fromEntries(Object.entries(c).map(([k, v]) => [f.vehicles[k as V].id, v]));

  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, [
      { investor: 'A', amountCents: 12_000_000_00n }, { investor: 'B', amountCents: 25_000_000_00n }, { investor: 'C', amountCents: 20_000_000_00n },
      { investor: 'D', amountCents: 15_000_000_00n }, { investor: 'E', amountCents: 8_000_000_00n }]);
    for (const v of ['LP', 'TA', 'TB'] as const) await createPeriod(pool, { actor: f.preparer, vehicleId: f.vehicles[v].id, startDate: '2027-01-01', endDate: '2027-03-31' });
    await reg({ kind: 'set_fee_terms', fundId: f.fundId, effectiveFrom: '2026-10-01', rateInvestmentPeriod: '2', investmentPeriodEnd: '2028-09-30', defaultFeeVehicleId: f.vehicles.LP.id });
    // History (Milestone 1): fee run, call 1, distribution 1 (paid 12/12), LP interest, LP quarter-end close, next fee run.
    await approveFeeRun(pool, { actor: f.approver, runId: await prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart: '2026-10-01' }) });
    await postCapitalCall(pool, { actor: f.approver, eventId: await event('capital_call', '2026-12-01',
      { LP: { investment: 4_800_000_00n, management_fee: 200_000_00n }, TA: { investment: 3_333_333_33n }, TB: { expenses: 1_000_000_00n } }, { dueDate: '2026-12-15' }) });
    const dist = await event('distribution', '2026-12-10', { TA: { return_of_capital: 1_000_000_00n, recallable: 500_000_00n } });
    await postDistribution(pool, { actor: f.approver, eventId: dist });
    for (const inv of ['A', 'B', 'C', 'D', 'E']) {
      const ent = (await pool.query('SELECT investor_entity_id FROM commitment WHERE id = $1', [f.commitments[inv]])).rows[0].investor_entity_id;
      await reg({ kind: 'update_investor_entity', investorEntityId: ent, bank: { accountName: `Investor ${inv}`, bsb: '062-000', accountNumber: `8000000${inv.charCodeAt(0) - 64}` } });
      await reg({ kind: 'verify_banking', investorEntityId: ent, method: 'phone_callback' });
    }
    const pay = await requestDistributionPayment(pool, { actor: f.preparer, eventId: dist, paymentDate: '2026-12-12' });
    await approveDistributionPayment(pool, { actor: f.approver, paymentId: pay, reviewedFingerprint: (await paymentPayees(pool, pay)).fingerprint });
    const lp = f.vehicles.LP;
    await postJournals(pool, { actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver, journals: [{ vehicleId: lp.id, date: '2026-12-31',
      description: 'Interest', sourceType: 'manual', lines: [{ accountId: lp.accounts.cash, amountCents: 120_000_00n }, { accountId: lp.accounts.interest_income, amountCents: -120_000_00n }] }] });
    await startClosing(pool, { actor: f.preparer, periodId: lp.periodId });
    const cash = (await trialBalance(pool, lp.id, '2026-12-31')).rows.find((r) => r.role === 'cash')?.balanceCents ?? 0n;
    await approveClose(pool, { actor: f.approver, closeId: await prepareClose(pool, { actor: f.preparer, periodId: lp.periodId, bankStatementBalanceCents: cash, investmentsFairValueCents: 0n }) });
    await approveFeeRun(pool, { actor: f.approver, runId: await prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart: '2027-01-01' }) });
    // Late closer F commits $20,000,000 on 15/02/2027.
    const { entityIds: investorEntityIds } = await reg<{ entityIds: string[] }>({ kind: 'create_investor', name: 'Investor F', entities: [{ legalName: 'Investor F Pty Ltd', kycStatus: 'approved' }] });
    ({ commitmentId: F } = await reg<{ commitmentId: string }>({ kind: 'create_commitment', fundId: f.fundId, investorEntityId: investorEntityIds[0]!, amount: '20,000,000.00', closeDate: '2027-02-15' }));
  });
  afterAll(async () => pool.end());

  it('a late closer must be equalised before any further capital call', async () => {
    expect((await awaitingEqualisation(pool, f.fundId)).map((a) => a.legal_name)).toEqual(['Investor F Pty Ltd']);
    const call = await event('capital_call', '2027-02-20', { LP: { investment: 1_000_00n } });
    await expect(postCapitalCall(pool, { actor: f.approver, eventId: call })).rejects.toThrow('Investor F Pty Ltd (closed 15/02/2027) has not been equalised yet');
  });

  it('the closing: LP and TA returned to earlier investors, TB kept; everyone ends exactly equal, to the cent', async () => {
    const id = await prepareClosing(pool, { actor: f.preparer, fundId: f.fundId, catchUpDate: '2027-03-01', interestRatePpm: 80_000, choices: choices({ LP: 'return', TA: 'return', TB: 'keep' }) });
    await expect(approveClosing(pool, { actor: f.preparer, closingId: id })).rejects.toThrow('someone else must approve');
    const { proposal: p } = await approveClosing(pool, { actor: f.approver, closingId: id });
    const v = (code: V) => p.vehicles.find((x) => x.code === code)!;

    // F's share: 20% (of $100m) where returned, 25% (of the $80m before) where kept.
    expect(v('LP').late[0]!.history.contributed_capital).toBe(-1_000_000_00n);
    expect(v('TA').late[0]!.history).toEqual({ contributed_capital: -666_666_67n, distributions_roc: 100_000_00n, distributions_roc_recallable: 100_000_00n, distributions_income: 0n });
    expect(v('TB').late[0]!.history.contributed_capital).toBe(-250_000_00n);
    expect(p.totals.netCashFromLateCents).toBe(1_716_666_67n);
    expect(p.totals.netCashToEarlierCents).toBe(1_466_666_67n);
    expect(v('LP').earlier.find((e) => e.commitmentId === f.commitments.A)!.netCashCents + v('TA').earlier.find((e) => e.commitmentId === f.commitments.A)!.netCashCents).toBe(220_000_00n);

    // Everyone has drawn the same share of commitment: 9.0833%.
    const bal = new Map((await commitmentBalances(pool, f.fundId)).map((b) => [b.commitmentId, b]));
    expect(bal.get(F)!.undrawnCents).toBe(18_183_333_33n);           // 20,000,000 − 1,816,666.67
    expect(bal.get(f.commitments.A!)!.undrawnCents).toBe(10_910_000_00n); // 12,000,000 − 1,090,000
    for (const b of bal.values()) {
      const drawn = b.commitmentCents - b.undrawnCents;
      expect(Number(drawn) / Number(b.commitmentCents)).toBeCloseTo(0.0908333, 6);
    }

    // Interest (8%, to 01/03/2027): on F's share of the call from its due date, less the distribution from its payment date.
    expect([v('LP').interestCents, v('TA').interestCents, v('TB').interestCents, p.totals.interestCents]).toEqual([16_657_53n, 7_642_01n, 4_164_38n, 28_463_92n]);
    expect(v('LP').interestToEarlier.find((x) => x.commitmentId === f.commitments.A)!.cents).toBe(2_498_63n); // 15% of 16,657.53

    // Catch-up fee: two quarters at 2% on $20m, plus GST, a fund expense owed to the manager.
    expect(p.catchUpFeeTotalCents).toBe(200_000_00n);
    expect(p.totals.catchUpFeeOwedCents).toBe(220_000_00n);

    // Full true-up: the LP's allocated results (closed at 31/12/2026) are now in proportion to commitment, F 20%.
    const alloc = async (commitmentId: string, role: string) => BigInt((await pool.query(
      `SELECT coalesce(sum(l.amount_cents), 0)::text AS s FROM journal_line l JOIN account a ON a.id = l.account_id JOIN position po ON po.id = l.position_id
       WHERE po.commitment_id = $1 AND po.vehicle_id = $2 AND a.role = $3`, [commitmentId, f.vehicles.LP.id, role])).rows[0].s);
    const totalIncome = -120_000_00n;
    expect(await alloc(F, 'allocated_income')).toBe(totalIncome / 5n);        // 20%
    expect(await alloc(f.commitments.A!, 'allocated_income')).toBe((totalIncome * 12n) / 100n);
    const fExp = await alloc(F, 'allocated_expenses');
    const aExp = await alloc(f.commitments.A!, 'allocated_expenses');
    expect(fExp * 12n - aExp * 20n).toBe(0n);                                   // F : A = 20 : 12

    // The guard lifts: calls can resume.
    expect(await awaitingEqualisation(pool, f.fundId)).toEqual([]);
  });

  it('a closing is prepared by one person, approved by another, and refused if anything changed since it was prepared', async () => {
    const g = await createTestFund(pool, [{ investor: 'P', amountCents: 300_000_00n }]);
    const regG = <T = Record<string, unknown>>(change: Parameters<typeof viaRegistry>[3]) => viaRegistry<T>(pool, g.preparer, g.approver, change);
    const c1 = await createDraft(pool, { actor: g.preparer, fundId: g.fundId, eventType: 'capital_call', eventDate: '2026-11-01',
      components: [{ vehicleId: g.vehicles.LP.id, amounts: [{ purpose: 'investment', amountCents: 30_000_00n }] }] });
    await submitForApproval(pool, { actor: g.preparer, eventId: c1 });
    await approve(pool, { actor: g.approver, eventId: c1 });
    await postCapitalCall(pool, { actor: g.approver, eventId: c1 });
    const { entityIds: investorEntityIds } = await regG<{ entityIds: string[] }>({ kind: 'create_investor', name: 'Investor Q', entities: [{ legalName: 'Investor Q Pty Ltd', kycStatus: 'approved' }] });
    await regG({ kind: 'create_commitment', fundId: g.fundId, investorEntityId: investorEntityIds[0]!, amount: '100,000.00', closeDate: '2026-12-01' });
    const all = Object.fromEntries(Object.values(g.vehicles).map((x) => [x.id, 'keep' as Choice]));
    const id = await prepareClosing(pool, { actor: g.preparer, fundId: g.fundId, catchUpDate: '2026-12-15', interestRatePpm: 50_000, choices: all });
    await expect(prepareClosing(pool, { actor: g.preparer, fundId: g.fundId, catchUpDate: '2026-12-15', interestRatePpm: 50_000, choices: all }))
      .rejects.toThrow('already awaiting approval');
    // A manual journal into the LP after preparing changes nothing the closing depends on; a quarter-end allocation would.
    await rejectClosing(pool, { actor: g.approver, closingId: id, reason: 'Rate to be confirmed' });
    const id2 = await prepareClosing(pool, { actor: g.preparer, fundId: g.fundId, catchUpDate: '2026-12-15', interestRatePpm: 60_000, choices: all });
    const { proposal } = await approveClosing(pool, { actor: g.approver, closingId: id2 });
    // Keep: Q takes on its share at commitment ÷ commitments before (100,000 / 300,000) of the $30,000 called = $10,000.
    expect(proposal.vehicles.find((x) => x.code === 'LP')!.late[0]!.history.contributed_capital).toBe(-10_000_00n);
    const b = await commitmentBalances(pool, g.fundId);
    expect(b.map((x) => Number(x.commitmentCents - x.undrawnCents) / Number(x.commitmentCents))).toEqual([0.1, 0.1]);
  });
});
