/**
 * Money is always integer cents as bigint. These helpers are the only place amounts become text.
 */
export type Cents = bigint;

const DOLLARS = /^-?\d+(\.\d{1,2})?$/;

/** Parses "1234.5" or "1234.56" into cents exactly. Rejects anything with more than 2 decimals. */
export function parseDollars(text: string): Cents {
  const s = text.replace(/,/g, '').trim();
  if (!DOLLARS.test(s)) throw new Error(`Not a valid dollar amount: "${text}"`);
  const negative = s.startsWith('-');
  const [whole = '0', frac = ''] = s.replace('-', '').split('.');
  const cents = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
  return negative ? -cents : cents;
}

/** Formats cents as an en-AU dollar string, e.g. 933333333n -> "$9,333,333.33". */
export function formatAud(cents: Cents): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}$${whole}.${frac}`;
}

/**
 * Splits `total` across `weights` pro rata, in whole cents.
 * Each share is rounded half-up; any residual (positive or negative) goes to the largest weight
 * (first one if tied) and is reported so the line can be flagged. Shares always sum exactly to `total`.
 */
export function allocateProRata(
  total: Cents,
  weights: readonly Cents[],
): { shares: Cents[]; residual: Cents; residualIndex: number | null } {
  if (weights.length === 0) throw new Error('Cannot allocate across no weights');
  if (weights.some((w) => w < 0n)) throw new Error('Weights must not be negative');
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum === 0n) throw new Error('Cannot allocate: weights sum to zero');

  const shares = weights.map((w) => divRoundHalfUp(total * w, sum));
  const residual = total - shares.reduce((a, b) => a + b, 0n);
  let residualIndex: number | null = null;
  if (residual !== 0n) {
    residualIndex = 0;
    weights.forEach((w, i) => {
      if (w > (weights[residualIndex!] ?? 0n)) residualIndex = i;
    });
    shares[residualIndex] = (shares[residualIndex] ?? 0n) + residual;
  }
  return { shares, residual, residualIndex };
}

function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (n * 2n + d) / (2n * d);
  return negative ? -q : q;
}
