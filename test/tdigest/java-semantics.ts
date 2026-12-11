/*
 * Comparison of the TypeScript t-Digest (which follows the C++ library) with datasketches-java's
 * TDigestDouble.
 *
 * Java reads and writes the same format and computes ranks, CDF and PMF with the same formulas,
 * so those match exactly. It differs from C++ in three places:
 *  1. getQuantile() interpolates with an fma-based weighted average
 *     (`fma(x2 - x1, w2 / total, x1)`), while C++ first divides both weights by their total and
 *     then adds the weighted values. The results can differ in the last bits. javaQuantile()
 *     below reproduces Java exactly.
 *  2. When merging centroids, Java never merges into the last input item (as in the original
 *     t-Digest), whereas the C++ condition `std::distance(buffer.end(), it) != 1` is always true.
 *  3. Merged centroid means use fma, and the scale function uses StrictMath.log (fdlibm) instead of
 *     the C library's log.
 * So digests Java builds from the same input can differ from the C++ (and TypeScript) ones.
 */
import { expect } from 'vitest';
import type { TDigestDouble } from '../../src/tdigest/index';

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

/** x = m * 2^e with an integer m (exact). */
function decompose(x: number): [bigint, number] {
  f64[0] = x;
  const hi = u32[1]!;
  const lo = u32[0]!;
  const biased = (hi >>> 20) & 0x7ff;
  let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let e: number;
  if (biased === 0) {
    e = -1074;
  } else {
    m |= 1n << 52n;
    e = biased - 1075;
  }
  return [hi >>> 31 ? -m : m, e];
}

/** Rounds m * 2^e to the nearest double (ties to even), for results in the normal range. */
function toDouble(m: bigint, e: number): number {
  const negative = m < 0n;
  if (negative) m = -m;
  const bits = m.toString(2).length;
  if (bits > 64) {
    // keep 64 bits plus a sticky bit: enough for a single correct rounding to 53 bits
    const shift = bits - 64;
    const sticky = (m & ((1n << BigInt(shift)) - 1n)) !== 0n;
    m >>= BigInt(shift);
    if (sticky) m |= 1n;
    e += shift;
  }
  const half = Math.trunc(e / 2);
  const r = Number(m) * 2 ** half * 2 ** (e - half);
  return negative ? -r : r;
}

/** Fused multiply-add a * b + c with a single rounding (Java Math.fma), for finite normal values. */
export function fma(a: number, b: number, c: number): number {
  const [ma, ea] = decompose(a);
  const [mb, eb] = decompose(b);
  const [mc, ec] = decompose(c);
  const mp = ma * mb;
  if (mp === 0n) return a * b + c;
  if (mc === 0n) return toDouble(mp, ea + eb);
  const ep = ea + eb;
  const emin = Math.min(ep, ec);
  const sum = (mp << BigInt(ep - emin)) + (mc << BigInt(ec - emin));
  return sum === 0n ? 0 : toDouble(sum, emin);
}

function copySign1(x: number): number {
  return x < 0 || Object.is(x, -0) ? -1 : 1;
}

/** TDigestDouble.weightedAverage */
export function javaWeightedAverage(x1: number, w1: number, x2: number, w2: number): number {
  const ratio = w2 / (w1 + w2);
  if (copySign1(x1) !== copySign1(x2)) return x1 * (1 - ratio) + x2 * ratio;
  return fma(x2 - x1, ratio, x1);
}

/** TDigestDouble.getQuantile, evaluated on the centroids of a (compressed) TypeScript digest. */
export function javaQuantile(td: TDigestDouble, rank: number): number {
  const c = [...td];
  const num = c.length;
  const cw = td.getTotalWeight();
  const min = td.getMinValue();
  const max = td.getMaxValue();
  if (num === 1) return c[0]!.mean;
  const weight = rank * cw;
  if (weight < 1) return min;
  if (weight > cw - 1.0) return max;
  const firstWeight = c[0]!.weight;
  if (firstWeight > 1 && weight < firstWeight / 2.0) {
    return min + ((weight - 1.0) / (firstWeight / 2.0 - 1.0)) * (c[0]!.mean - min);
  }
  const lastWeight = c[num - 1]!.weight;
  if (lastWeight > 1 && cw - weight <= lastWeight / 2.0) {
    if (lastWeight === 2) return max;
    return max - ((cw - weight - 1.0) / (lastWeight / 2.0 - 1.0)) * (max - c[num - 1]!.mean);
  }
  let weightSoFar = firstWeight / 2.0;
  for (let i = 0; i < num - 1; i++) {
    const dw = (c[i]!.weight + c[i + 1]!.weight) / 2.0;
    if (weightSoFar + dw > weight) {
      let leftWeight = 0;
      if (c[i]!.weight === 1) {
        if (weight - weightSoFar < 0.5) return c[i]!.mean;
        leftWeight = 0.5;
      }
      let rightWeight = 0;
      if (c[i + 1]!.weight === 1) {
        if (weightSoFar + dw - weight <= 0.5) return c[i + 1]!.mean;
        rightWeight = 0.5;
      }
      const w1 = weight - weightSoFar - leftWeight;
      const w2 = weightSoFar + dw - weight - rightWeight;
      return javaWeightedAverage(c[i]!.mean, w2, c[i + 1]!.mean, w1);
    }
    weightSoFar += dw;
  }
  const w1 = weight - cw - c[num - 1]!.weight / 2.0;
  const w2 = c[num - 1]!.weight / 2.0 - w1;
  return javaWeightedAverage(c[num - 1]!.mean, w1, max, w2);
}

/** Query results reported by Java for one t-Digest image. */
export interface JavaTDigestDump {
  k: number;
  totalWeight: number;
  isEmpty: boolean;
  min?: number;
  max?: number;
  rankPoints?: number[];
  ranks?: number[];
  fractions?: number[];
  quantiles?: number[];
  splitPoints?: number[];
  cdf?: number[];
  pmf?: number[];
  reserialized: string;
}

/**
 * Checks a digest (without buffered values) against Java's report for the same image: everything
 * matches exactly; Java's quantiles match the emulation of Java's formula exactly, and ours differ
 * by rounding only (1e-12 of the value range). Returns the number of quantiles that differ.
 */
export function checkAgainstJava(td: TDigestDouble, e: JavaTDigestDump, ctx: string): number {
  expect(td.getK(), ctx).toBe(e.k);
  expect(td.getTotalWeight(), ctx).toBe(e.totalWeight);
  expect(td.isEmpty(), ctx).toBe(e.isEmpty);
  let differences = 0;
  if (!e.isEmpty) {
    expect(td.getMinValue(), ctx).toBe(e.min);
    expect(td.getMaxValue(), ctx).toBe(e.max);
    expect(
      e.rankPoints!.map((x) => td.getRank(x)),
      ctx,
    ).toEqual(e.ranks);
    expect(td.getCDF(e.splitPoints!), ctx).toEqual(e.cdf);
    expect(td.getPMF(e.splitPoints!), ctx).toEqual(e.pmf);
    expect(
      e.fractions!.map((r) => javaQuantile(td, r)),
      ctx,
    ).toEqual(e.quantiles);
    e.fractions!.forEach((r, i) => {
      const ours = td.getQuantile(r);
      const java = e.quantiles![i]!;
      if (ours !== java) {
        differences++;
        expect(Math.abs(ours - java), `${ctx} rank ${r}`).toBeLessThanOrEqual(1e-12 * (e.max! - e.min!));
      }
    });
  }
  expect(Buffer.from(td.serialize()).toString('hex'), ctx).toBe(e.reserialized);
  return differences;
}
