import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { allocateProRata } from '../../src/money.js';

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

describe('Milestone 1 end to end (to be built)', () => {
  it.todo('Build step 4: post the step 1 capital call through the call engine and match every figure');
  it.todo('Build step 5: post the step 2 distribution through the distribution engine and match every figure');
  it.todo('Build step 6: run the step 3 quarter-end, generate capital statements and lock the period');
  it.todo('Build step 8: every control in step 4 is refused with a clear reason and an audit entry');
});
