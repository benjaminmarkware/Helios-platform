import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { parse } from 'yaml';
import { allocateProRata } from '../../src/money.js';
import { approve, createDraft, submitForApproval, type Purpose } from '../../src/events/fund-events.js';
import { postCapitalCall } from '../../src/engines/post-call.js';
import { postDistribution } from '../../src/engines/post-distribution.js';
import { issueDistributionNotices } from '../../src/documents/distribution-notice.js';
import { issueCallNotices } from '../../src/documents/call-notice.js';
import { fileStore } from '../../src/documents/store.js';
import { commitmentBalances, trialBalance } from '../../src/ledger/balances.js';
import { createTestFund, makePool, type TestFund } from '../helpers.js';

// The Milestone 1 acceptance scenario (m1-scenario.yaml) is the definition of done.
// Part 1 checks the scenario's own figures are internally consistent and match the allocation rules,
// so the targets we build against are right. Part 2 lists the end-to-end steps still to be built.

const here = path.dirname(fileURLToPath(import.meta.url));
const scenario = parse(readFileSync(path.join(here, 'm1-scenario.yaml'), 'utf8')) as Scenario;

interface Scenario {
  fund: { commitments: Array<{ investor: string; amount: number }>; total_commitments: number };
  steps: Array<{
    id: string;
    components?: Array<{
      vehicle: string;
      total: number;
      purposes?: Record<string, number>;
      types?: Record<string, number>;
      recallable?: number;
    }>;
    expect: {
      event_total?: number;
      investor_lines?: number;
      lines?: Record<string, Record<string, number>>;
      rounding_residuals?: number;
      undrawn_after?: Record<string, number>;
    };
  }>;
}

const c = (n: number) => BigInt(n);
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
const investors = scenario.fund.commitments.map((x) => x.investor);
const commitmentOf = (inv: string) => c(scenario.fund.commitments.find((x) => x.investor === inv)!.amount);
const step = (id: string) => scenario.steps.find((s) => s.id === id)!;

describe('acceptance scenario figures are consistent', () => {
  it('commitments add up to the fund total ($80,000,000)', () => {
    expect(sum(scenario.fund.commitments.map((x) => c(x.amount)))).toBe(c(scenario.fund.total_commitments));
  });

  const call = step('step1_capital_call');

  it('step 1: each vehicle\'s purposes add up to its total, and the vehicles to the event total', () => {
    for (const comp of call.components!) {
      expect(sum(Object.values(comp.purposes!).map(c))).toBe(c(comp.total));
    }
    expect(sum(call.components!.map((x) => c(x.total)))).toBe(c(call.expect.event_total!));
  });

  it('step 1: every expected investor line is the pro rata share of commitments, to the cent', () => {
    const weights = investors.map(commitmentOf);
    let lines = 0;
    let residuals = 0;
    for (const comp of call.components!) {
      const { shares, residual } = allocateProRata(c(comp.total), weights);
      if (residual !== 0n) residuals++;
      const expected = call.expect.lines![comp.vehicle]!;
      investors.forEach((inv, i) => expect(shares[i], `${comp.vehicle} / ${inv}`).toBe(c(expected[inv]!)));
      expect(sum(Object.values(expected).map(c))).toBe(c(comp.total));
      lines += investors.length;
    }
    expect(lines).toBe(call.expect.investor_lines);
    expect(residuals).toBe(call.expect.rounding_residuals);
  });

  it('step 1: Investor A undrawn after the call is commitment less A\'s lines in every vehicle', () => {
    const aCalled = sum(Object.values(call.expect.lines!).map((v) => c(v.A!)));
    expect(commitmentOf('A') - aCalled).toBe(c(call.expect.undrawn_after!.A!));
  });

  const dist = step('step2_distribution');

  it('step 2: distribution lines follow each investor\'s capital in that vehicle, and add up', () => {
    for (const comp of dist.components!) {
      const capitalInVehicle = investors.map((inv) => c(call.expect.lines![comp.vehicle]![inv]!));
      const { shares } = allocateProRata(c(comp.total), capitalInVehicle);
      const expected = dist.expect.lines![comp.vehicle]!;
      investors.forEach((inv, i) => expect(shares[i], `${comp.vehicle} / ${inv}`).toBe(c(expected[inv]!)));
      expect(sum(Object.values(expected).map(c))).toBe(c(comp.total));
    }
  });

  it('step 2: Investor A undrawn rises by A\'s share of the recallable amount', () => {
    const comp = dist.components![0]!;
    const aShareOfRecallable = (c(comp.recallable!) * c(dist.expect.lines![comp.vehicle]!.A!)) / c(comp.total);
    expect(c(call.expect.undrawn_after!.A!) + aShareOfRecallable).toBe(c(dist.expect.undrawn_after!.A!));
  });
});

describe('Milestone 1 end to end', () => {
  let pool: pg.Pool;
  let f: TestFund;
  beforeAll(async () => {
    pool = makePool();
    f = await createTestFund(pool, scenario.fund.commitments.map((x) => ({ investor: x.investor, amountCents: c(x.amount) })));
  });
  afterAll(async () => pool.end());

  it('step 1: the capital call, prepared, approved, posted and noticed — every figure to the cent', async () => {
    const call = step('step1_capital_call');
    const vehicleId = (code: string) => f.vehicles[code as 'LP' | 'TA' | 'TB'].id;

    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'capital_call', eventDate: '2026-12-01', dueDate: '2026-12-15',
      description: 'Acceptance scenario call',
      components: call.components!.map((comp) => ({
        vehicleId: vehicleId(comp.vehicle),
        amounts: Object.entries(comp.purposes!).map(([purpose, amt]) => ({ purpose: purpose as Purpose, amountCents: c(amt) })),
      })),
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await expect(approve(pool, { actor: f.preparer, eventId })).rejects.toThrow(/someone else must approve/);
    await approve(pool, { actor: f.approver, eventId });
    const posted = await postCapitalCall(pool, { actor: f.approver, eventId });

    expect(posted.totalCents).toBe(c(call.expect.event_total!));
    expect(posted.investorLines).toBe(call.expect.investor_lines);
    expect(posted.positionsCreated).toBe(15);
    expect(posted.roundingAdjustments).toBe(call.expect.rounding_residuals);

    // Every investor line, by vehicle and investor, exactly as the scenario expects.
    const { rows } = await pool.query<{ code: string; legal_name: string; amount_cents: bigint }>(
      `SELECT v.code, ie.legal_name, il.amount_cents
       FROM investor_line il
       JOIN event_component ec ON ec.id = il.component_id JOIN vehicle v ON v.id = ec.vehicle_id
       JOIN position p ON p.id = il.position_id JOIN commitment cm ON cm.id = p.commitment_id
       JOIN investor_entity ie ON ie.id = cm.investor_entity_id
       WHERE ec.fund_event_id = $1`, [eventId]);
    for (const [vehicle, byInvestor] of Object.entries(call.expect.lines!)) {
      for (const [inv, amt] of Object.entries(byInvestor)) {
        const line = rows.find((r) => r.code === vehicle && r.legal_name === `Investor ${inv} Pty Ltd`);
        expect(line?.amount_cents, `${vehicle} / ${inv}`).toBe(c(amt));
      }
    }

    for (const v of ['LP', 'TA', 'TB'] as const) {
      expect((await trialBalance(pool, f.vehicles[v].id, '2026-12-31')).netCents).toBe(0n);
    }
    const a = (await commitmentBalances(pool, f.fundId)).find((b) => b.commitmentId === f.commitments.A)!;
    expect(a.undrawnCents).toBe(c(call.expect.undrawn_after!.A!));

    const notices = await issueCallNotices(pool, {
      actor: f.approver, eventId, store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-m1-'))),
    });
    expect(notices).toHaveLength(5);
    expect(notices.find((n) => n.commitmentId === f.commitments.A)!.totalCents).toBe(140_000_000n); // $1,400,000.00
  });

  it('step 2: the Trust A distribution, split by capital in Trust A, recallable added back — every figure to the cent', async () => {
    const dist = step('step2_distribution');
    const comp = dist.components![0]!;
    const eventId = await createDraft(pool, {
      actor: f.preparer, fundId: f.fundId, eventType: 'distribution', eventDate: '2026-12-10',
      description: 'Acceptance scenario distribution',
      components: [{
        vehicleId: f.vehicles[comp.vehicle as 'TA'].id,
        amounts: [{ purpose: 'return_of_capital', amountCents: c(comp.types!.return_of_capital!), recallableCents: c(comp.recallable!) }],
      }],
    });
    await submitForApproval(pool, { actor: f.preparer, eventId });
    await approve(pool, { actor: f.approver, eventId });
    const posted = await postDistribution(pool, { actor: f.approver, eventId });
    expect(posted.totalCents).toBe(c(comp.total));
    expect(posted.roundingAdjustments).toBe(0);

    const { rows } = await pool.query<{ legal_name: string; amount_cents: bigint }>(
      `SELECT ie.legal_name, il.amount_cents
       FROM investor_line il
       JOIN event_component ec ON ec.id = il.component_id
       JOIN position p ON p.id = il.position_id JOIN commitment cm ON cm.id = p.commitment_id
       JOIN investor_entity ie ON ie.id = cm.investor_entity_id
       WHERE ec.fund_event_id = $1`, [eventId]);
    for (const [inv, amt] of Object.entries(dist.expect.lines!.TA!)) {
      expect(rows.find((r) => r.legal_name === `Investor ${inv} Pty Ltd`)?.amount_cents, inv).toBe(c(amt));
    }
    expect((await trialBalance(pool, f.vehicles.TA.id, '2026-12-31')).netCents).toBe(0n);
    const a = (await commitmentBalances(pool, f.fundId)).find((b) => b.commitmentId === f.commitments.A)!;
    expect(a.undrawnCents).toBe(c(dist.expect.undrawn_after!.A!));

    const notices = await issueDistributionNotices(pool, {
      actor: f.approver, eventId, store: fileStore(await mkdtemp(path.join(tmpdir(), 'helios-m1-'))),
    });
    expect(notices).toHaveLength(5);
  });
  it.todo('Build step 6: run the step 3 quarter-end, generate capital statements and lock the period');
  it.todo('Build step 8: every control in step 4 is refused with a clear reason and an audit entry');
});
