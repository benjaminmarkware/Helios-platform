import { describe, expect, it } from 'vitest';
import { allocateProRata, formatAud, parseDollars } from '../src/money.js';

describe('money', () => {
  it('parses and formats dollars exactly, in cents', () => {
    expect(parseDollars('9,333,333.33')).toBe(933_333_333n);
    expect(parseDollars('0.1')).toBe(10n);
    expect(parseDollars('-12')).toBe(-1_200n);
    expect(formatAud(933_333_333n)).toBe('$9,333,333.33');
    expect(formatAud(-5n)).toBe('-$0.05');
    expect(() => parseDollars('1.234')).toThrow(/Not a valid dollar amount/);
  });

  it('allocates pro rata in cents and always sums exactly to the total', () => {
    const { shares, residual } = allocateProRata(100n, [1n, 1n, 1n]);
    expect(shares.reduce((a, b) => a + b, 0n)).toBe(100n);
    expect(residual).toBe(1n); // 33.33... rounds to 33 three times; the extra cent goes to the first (largest, tied) share
    expect(shares).toEqual([34n, 33n, 33n]);
  });

  it('puts the rounding residual on the largest weight and reports where', () => {
    const r = allocateProRata(1_000n, [3n, 7n, 3n]);
    expect(r.shares.reduce((a, b) => a + b, 0n)).toBe(1_000n);
    expect(r.residualIndex).toBe(r.residual === 0n ? null : 1);
  });

  it('refuses to allocate across nothing', () => {
    expect(() => allocateProRata(100n, [])).toThrow();
    expect(() => allocateProRata(100n, [0n, 0n])).toThrow(/sum to zero/);
  });
});
