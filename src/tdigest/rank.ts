export const fround = Math.fround;

/** Options for t-Digest rank, CDF and PMF queries. */
export interface TDigestRankOptions {
  /** Select the older treatment of tied means and float arithmetic used by Apache 5.2. */
  interpolation?: 'current' | 'apache-5.2';
}

export function useLegacyRanks(options?: TDigestRankOptions): boolean {
  const mode = options?.interpolation ?? 'current';
  if (mode === 'apache-5.2') return true;
  if (mode !== 'current') throw new RangeError('Unsupported rank interpolation');
  return false;
}

// Validate at storage precision before any query can compress the buffer.
export function prepareSplitPoints(values: readonly number[], isFloat: boolean): number[] {
  const size = values.length;
  const points = new Array<number>(size + 1);
  let previous = -Infinity;
  for (let i = 0; i < size; i++) {
    const v = isFloat ? fround(values[i]!) : values[i]!;
    if (typeof v !== 'number') throw new TypeError('split points must be numbers');
    if (Number.isNaN(v)) throw new RangeError('Values must not be NaN');
    if (i > 0 && !(previous < v)) {
      throw new RangeError('Values must be unique and monotonically increasing');
    }
    points[i] = v;
    previous = v;
  }
  return points;
}

export function weightedAverage(x1: number, w1: number, x2: number, w2: number): number {
  if (x1 === x2 || w2 === 0) return x1;
  if (w1 === 0) return x2;
  const total = w1 + w2;
  // Match the C++ evaluation order for ordinary values, with scaling for overflow.
  let average = (x1 * w1 + x2 * w2) / total;
  if (!Number.isFinite(average)) {
    average = x1 * (w1 / total) + x2 * (w2 / total);
    if (!Number.isFinite(average)) average = x1 + (x2 - x1) * (w2 / total);
  }
  // Rounding can move the result outside two closely spaced, ordered means.
  return Math.max(x1, Math.min(x2, average));
}

/** first index in [from, to) with means[i] >= value (std::lower_bound with centroid_cmp) */
export function lowerBound(means: Float64Array | Float32Array, from: number, to: number, value: number): number {
  let lo = from;
  let hi = to;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (means[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** first index in [from, to) with value < means[i] (std::upper_bound with centroid_cmp) */
export function upperBound(means: Float64Array | Float32Array, from: number, to: number, value: number): number {
  let lo = from;
  let hi = to;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (value < means[mid]!) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}
