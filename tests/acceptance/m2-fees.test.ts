import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { parse } from 'yaml';
import { approveClose, prepareClose } from '../../src/close/quarter-end.js';
import { postCapitalCall } from '../../src/engines/post-call.js';
import { postDistribution } from '../../src/engines/post-distribution.js';
import { approve, createDraft, submitForApproval, type Purpose } from '../../src/events/fund-events.js';
import { approveFeeRun, offsetsCarriedForward, prepareFeeRun, previewFeeRun, rejectFeeRun } from '../../src/fees/run.js';
import { approveOffsettableFee, recordOffsettableFee, type FeeType } from '../../src/fees/terms.js';
import { trialBalance } from '../../src/ledger/balances.js';
import { createPeriod, startClosing } from '../../src/ledger/periods.js';
import { postJournals } from '../../src/ledger/post.js';
import { createTestFund, makePool, viaRegistry, type TestFund } from '../helpers.js';

/** Milestone 2, part 1: the management fee scenario (tests/acceptance/m2-fees-scenario.yaml), to the cent. */
type V = 'LP' | 'TA' | 'TB';
interface Scenario {
  fund: {
    commitments: Record<string, number>;
    fee_terms: { rate_investment_period_ppm: number; rate_post_investment_period_ppm: number; investment_period_end: string; ritc_rate_percent: number;
      offset_percent: Record<FeeType, number> };
  };
  activity: Array<Record<string, unknown> & { date: string }>;
  offsettable_fees: Array<{ date: string; company: string; vehicle: V; type: FeeType; received: number }>;
  fee_runs: Array<{ id: string; charge_date: string; expect: { vehicles: Partial<Record<V, Record<string, number>>> } }>;
}
const scenario = parse(readFileSync(new URL('./m2-fees-scenario.yaml', import.meta.url), 'utf8')) as Scenario;
const c = (n: number) => BigInt(n);
const FIELD: Record<string, string> = {
  gross_fee: 'grossFeeCents', offset_applied: 'offsetAppliedCents', net_fee: 'netFeeCents', gst: 'gstCents', ritc: 'ritcCents',
  non_recoverable_gst: 'nonRecoverableGstCents', owed_to_manager: 'owedCents', carry_forward: 'carryForwardCents',
};

describe('Milestone 2 acceptance: management fees', () => {
  let pool: pg.Pool;
  let f: TestFund;
  const run = async (quarterStart: string) => {
    const id = await prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart });
    return (await approveFeeRun(pool, { actor: f.approver, runId: id })).proposal;
  };
  const check = (id: string, proposal: Awaited<ReturnType<typeof run>>) => {
    const exp = scenario.fee_runs.find((r) => r.id === id)!.expect.vehicles;
    for (const v of proposal.vehicles) {
      const e = exp[v.code as V];
      if (!e) { expect(v.grossFeeCents, `${id} ${v.code} gross`).toBe(0n); continue; }
      for (const [k, val] of Object.entries(e)) expect((v as unknown as Record<string, bigint>)[FIELD[k]!], `${id} ${v.code} ${k}`).toBe(c(val));
    }
  };
  const roleBalance = async (v: V, role: string, asAt: string) =>
    (await trialBalance(pool, f.vehicles[v].id, asAt)).rows.find((r) => r.role === role)?.balanceCents ?? 0n;
  async function event(type: 'capital_call' | 'distribution', date: string, components: Record<string, Record<string, number>>) {
    const eventId = await createDraft(pool, { actor: f.preparer, fundId: f.fundId, eventType: type, eventDate: date,
      components: Object.entries(components).map(([v, amounts]) => ({ vehicleId: f.vehicles[v as V].id,
        amounts: Object.entries(amounts).map(([purpose, cents]) => ({ purpose: purpose as Purpose, amountCents: c(cents) })) })) });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    await (type === 'capital_call' ? postCapitalCall : postDistribution)(pool, { actor: f.approver, eventId });
  }
  const journal = (v: V, date: string, description: string, debit: string, credit: string, cents: number) => postJournals(pool, {
    actor: f.preparer, preparedBy: f.preparer, approvedBy: f.approver,
    journals: [{ vehicleId: f.vehicles[v].id, date, description, sourceType: 'manual',
      lines: [{ accountId: f.vehicles[v].accounts[debit as 'cash'], amountCents: c(cents) }, { accountId: f.vehicles[v].accounts[credit as 'cash'], amountCents: -c(cents) }] }] });
  const offset = async (o: Scenario['offsettable_fees'][number]) => {
    const id = await recordOffsettableFee(pool, { actor: f.preparer, fundId: f.fundId, vehicleId: f.vehicles[o.vehicle].id, receivedDate: o.date,
      company: o.company, feeType: o.type, amountCents: c(o.received) });
    return id;
  };

  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, Object.entries(scenario.fund.commitments).map(([investor, cents]) => ({ investor, amountCents: c(cents) })));
    for (const v of ['LP', 'TA', 'TB'] as const) {
      await createPeriod(pool, { actor: f.preparer, vehicleId: f.vehicles[v].id, startDate: '2027-01-01', endDate: '2027-03-31' });
      await createPeriod(pool, { actor: f.preparer, vehicleId: f.vehicles[v].id, startDate: '2027-04-01', endDate: '2027-06-30' });
    }
    const t = scenario.fund.fee_terms;
    await viaRegistry(pool, f.preparer, f.approver, {
      kind: 'set_fee_terms', fundId: f.fundId, effectiveFrom: '2026-10-01', rateInvestmentPeriod: String(t.rate_investment_period_ppm / 10000),
      ratePostInvestmentPeriod: String(t.rate_post_investment_period_ppm / 10000), investmentPeriodEnd: t.investment_period_end,
      defaultFeeVehicleId: f.vehicles.LP.id, ritcPercent: String(t.ritc_rate_percent),
      offsetPercent: Object.fromEntries(Object.entries(t.offset_percent).map(([k, v]) => [k, String(v)])),
    });
  });
  afterAll(async () => pool.end());

  it('quarter 1 (01/10/2026): commitment basis, nothing invested yet, so all to the default vehicle (LP)', async () => {
    const p = await run('2026-10-01');
    check('q1_commitment_basis_default_vehicle', p);
    expect(p.usedDefaultVehicle).toBe(true);
    expect(p.segments).toEqual([expect.objectContaining({ basis: 'commitment', fraction: 'quarter', days: 92 })]);
    // On the LP's books: gross fee, GST split into recoverable and not, and the amount owed to the manager.
    expect([await roleBalance('LP', 'management_fees', '2026-10-01'), await roleBalance('LP', 'gst_receivable', '2026-10-01'),
      await roleBalance('LP', 'non_recoverable_gst', '2026-10-01'), await roleBalance('LP', 'management_fee_payable', '2026-10-01')])
      .toEqual([400_000_00n, 30_000_00n, 10_000_00n, -440_000_00n]);
    // No double charging.
    await expect(prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart: '2026-10-01' })).rejects.toThrow('has already been approved');
  });

  it('quarter 2 (01/01/2027): split by investment capital; offsets reduce each vehicle\'s fee before GST', async () => {
    for (const a of scenario.activity.filter((x) => x.date < '2027-01-01')) {
      if (a.call) await event('capital_call', a.date, a.call as Record<string, Record<string, number>>);
      if (a.distribution) await event('distribution', a.date, a.distribution as Record<string, Record<string, number>>);
      for (const [v, cents] of Object.entries((a.purchase_at_cost ?? {}) as Record<V, number>)) await journal(v as V, a.date, 'Buy investment', 'investments_cost', 'cash', cents);
      for (const [v, cents] of Object.entries((a.sale_at_cost ?? {}) as Record<V, number>)) await journal(v as V, a.date, 'Sale at cost', 'cash', 'investments_cost', cents);
    }
    for (const o of scenario.offsettable_fees.filter((x) => x.date < '2027-01-01')) await approveOffsettableFee(pool, { actor: f.approver, feeId: await offset(o) });

    // A fee run is prepared by one person and approved by another.
    const id = await prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart: '2027-01-01' });
    await expect(approveFeeRun(pool, { actor: f.preparer, runId: id })).rejects.toThrow('someone else must approve');
    // Runs go in order.
    await expect(prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart: '2027-04-01' })).rejects.toThrow('approve or reject the run for the quarter starting 01/01/2027 first');
    const p = (await approveFeeRun(pool, { actor: f.approver, runId: id })).proposal;
    check('q2_commitment_basis_split_by_investment_capital_with_offsets', p);
    // Gross fee and offset shown separately on the books.
    expect(await roleBalance('LP', 'management_fee_offsets', '2027-01-01')).toBe(-10_000_00n);
    expect(await roleBalance('TA', 'management_fee_offsets', '2027-01-01')).toBe(-50_000_00n);
  });

  it('quarter 3 (01/04/2027): invested capital basis after a sale and a write-off; an offset larger than the fee carries forward', async () => {
    for (const a of scenario.activity.filter((x) => x.date >= '2027-01-01')) {
      for (const [v, cents] of Object.entries((a.write_off_at_cost ?? {}) as Record<V, number>)) await journal(v as V, a.date, 'Write-off', 'realised_gain', 'investments_cost', cents);
    }
    const [breakFee] = scenario.offsettable_fees.filter((x) => x.date >= '2027-01-01');
    const breakId = await offset(breakFee!);

    // Prepared before the break fee is approved, then the break fee is approved: the run must not post as prepared.
    const stale = await prepareFeeRun(pool, { actor: f.preparer, fundId: f.fundId, quarterStart: '2027-04-01' });
    await approveOffsettableFee(pool, { actor: f.approver, feeId: breakId });
    await expect(approveFeeRun(pool, { actor: f.approver, runId: stale })).rejects.toThrow('The fees have changed since this run was prepared');
    await rejectFeeRun(pool, { actor: f.approver, runId: stale, reason: 'Break fee approved after preparation' });

    const p = await run('2027-04-01');
    check('q3_invested_capital_basis_offset_exceeds_fee', p);
    expect(p.segments.map((s) => s.basis)).toEqual(['invested_capital']);
    expect(await offsetsCarriedForward(pool, f.fundId)).toEqual([{ code: 'LP', cents: 0n }, { code: 'TA', cents: 20_000_00n }, { code: 'TB', cents: 0n }]);
    // The carried-forward offset is offered to the next quarter, once.
    const next = await previewFeeRun(pool, f.fundId, '2027-07-01');
    expect(next.vehicles.find((v) => v.code === 'TA')!.offsetsAvailableCents).toBe(20_000_00n);
  });

  it('the quarter-end close allocates the fee, offsets and non-recoverable GST like any other expense', async () => {
    const lp = f.vehicles.LP;
    await startClosing(pool, { actor: f.preparer, periodId: lp.periodId });
    const bank = await roleBalance('LP', 'cash', '2026-12-31');
    const cost = await roleBalance('LP', 'investments_cost', '2026-12-31');
    const r = await approveClose(pool, { actor: f.approver, closeId: await prepareClose(pool, {
      actor: f.preparer, periodId: lp.periodId, bankStatementBalanceCents: bank, investmentsFairValueCents: cost,
    }) });
    expect(r.checks.every((x) => x.passed)).toBe(true);
    // LP's quarter-1 fee ($400,000 + $10,000 non-recoverable GST) is in investors' allocated expenses, A's share 15%.
    const a = (await pool.query<{ s: string }>(
      `SELECT (-coalesce(sum(l.amount_cents), 0))::text AS s FROM journal_line l JOIN account ac ON ac.id = l.account_id JOIN position p ON p.id = l.position_id
       WHERE ac.role = 'allocated_expenses' AND p.vehicle_id = $1 AND p.commitment_id = $2`, [lp.id, f.commitments.A])).rows[0]!.s;
    expect(BigInt(a)).toBe(-61_500_00n);
  });
});
