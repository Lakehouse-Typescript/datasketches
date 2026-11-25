/*
 * Emulation of the query semantics of datasketches-java's classic Quantiles sketches, used to
 * compare the TypeScript port (which follows the C++ library) with Java exactly.
 *
 * Java differs from C++ by design in two ways:
 *  1. Its sorted view includes the exact min and max items (quantilescommon/IncludeMinMax): if
 *     the smallest retained item is not the min, the min is prepended with cumulative weight 1;
 *     if the largest is not the max, the max is appended with the total weight and the previous
 *     entry gets total - 1.
 *  2. getQuantile() rounds the natural rank to 1e-7 before taking ceil (inclusive) or floor
 *     (exclusive) when n <= 1e7 (QuantilesUtil.getNaturalRank), whereas C++ computes
 *     ceil(rank * n) directly. E.g. for n = 100, rank 0.14: 0.14 * 100 = 14.000000000000002,
 *     so C++ looks for cumulative weight 15 and Java for 14.
 */
import { expect } from 'vitest';
import type { Comparator } from '../../src/common/comparator';
import { StringSerDe } from '../../src/common/serde';
import { QuantilesDoublesSketch, QuantilesSketch, type AnyQuantilesSketch } from '../../src/quantiles/index';

type Item = number | string;
const serde = new StringSerDe();
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** QuantilesUtil.tailRoundingFactor */
export const TAIL_ROUNDING_FACTOR = 1e7;

/** A sorted view with Java's min/max adjustment. */
export interface JavaSortedView<T> {
  items: T[];
  cumWeights: number[];
  n: number;
  comparator: Comparator<T>;
}

/** Builds Java's sorted view from the (C++ semantics) sorted view of a TypeScript sketch. */
export function javaSortedView<T>(sk: AnyQuantilesSketch<T>): JavaSortedView<T> {
  const comparator = sk.getComparator();
  const view = sk.getSortedView();
  const items = view.getItems();
  const cumWeights = view.getCumulativeWeights();
  const min = sk.getMinItem();
  const max = sk.getMaxItem();
  const adjLow = comparator(items[0]!, min) !== 0;
  const adjHigh = comparator(items[items.length - 1]!, max) !== 0;
  if (adjLow) {
    items.unshift(min);
    cumWeights.unshift(1);
  }
  if (adjHigh) {
    const total = cumWeights[cumWeights.length - 1]!;
    cumWeights[cumWeights.length - 1] = total - 1;
    items.push(max);
    cumWeights.push(total);
  }
  return { items, cumWeights, n: sk.getN(), comparator };
}

/** QuantilesUtil.getNaturalRank */
export function javaNaturalRank(rank: number, n: number, inclusive: boolean): number {
  let naturalRank = rank * n;
  if (n <= TAIL_ROUNDING_FACTOR) {
    naturalRank = Math.round(naturalRank * TAIL_ROUNDING_FACTOR) / TAIL_ROUNDING_FACTOR;
  }
  return inclusive ? Math.ceil(naturalRank) : Math.floor(naturalRank);
}

/** Java getQuantile: first entry with cumulative weight >= (inclusive) or > (exclusive) the natural rank. */
export function javaQuantile<T>(v: JavaSortedView<T>, rank: number, inclusive: boolean): T {
  const nr = javaNaturalRank(rank, v.n, inclusive);
  for (let i = 0; i < v.cumWeights.length; i++) {
    const w = v.cumWeights[i]!;
    if (inclusive ? w >= nr : w > nr) return v.items[i]!;
  }
  return v.items[v.items.length - 1]!;
}

/** Java getRank: cumulative weight of the last entry <= (inclusive) or < (exclusive) the item. */
export function javaRank<T>(v: JavaSortedView<T>, item: T, inclusive: boolean): number {
  let index = -1;
  for (let i = 0; i < v.items.length; i++) {
    const c = v.comparator(v.items[i]!, item);
    if (inclusive ? c <= 0 : c < 0) index = i;
    else break;
  }
  return index === -1 ? 0 : v.cumWeights[index]! / v.n;
}

/** Java getCDF (ranks of the split points followed by 1). */
export function javaCDF<T>(v: JavaSortedView<T>, splitPoints: readonly T[], inclusive: boolean): number[] {
  return [...splitPoints.map((p) => javaRank(v, p, inclusive)), 1];
}

/** Java getPMF (differences of the CDF). */
export function javaPMF<T>(v: JavaSortedView<T>, splitPoints: readonly T[], inclusive: boolean): number[] {
  const b = javaCDF(v, splitPoints, inclusive);
  for (let i = b.length - 1; i > 0; i--) b[i]! -= b[i - 1]!;
  return b;
}

/**
 * Collapses runs of equal items to their last entry. Java and C++ may order the entries of equal
 * items (from different levels) differently, which changes the cumulative weight of individual
 * entries but no query result; the collapsed view is identical.
 */
export function collapseEqualItems<T>(
  items: readonly T[],
  cumWeights: readonly number[],
  comparator: Comparator<T>,
): { items: T[]; cumWeights: number[] } {
  const out = { items: [] as T[], cumWeights: [] as number[] };
  for (let i = 0; i < items.length; i++) {
    if (i + 1 < items.length && comparator(items[i]!, items[i + 1]!) === 0) continue;
    out.items.push(items[i]!);
    out.cumWeights.push(cumWeights[i]!);
  }
  return out;
}

/** Query results reported by Java for one image. */
export interface JavaDump {
  n: number;
  k: number;
  numRetained: number;
  isEmpty: boolean;
  isEstimationMode: boolean;
  min?: Item;
  max?: Item;
  iterItems?: Item[];
  iterWeights?: number[];
  viewItems?: Item[];
  viewCumWeights?: number[];
  rankPoints?: Item[];
  ranksIncl?: number[];
  ranksExcl?: number[];
  fractions?: number[];
  quantilesIncl?: Item[];
  quantilesExcl?: Item[];
  splitPoints?: Item[];
  cdfIncl?: number[];
  cdfExcl?: number[];
  pmfIncl?: number[];
  pmfExcl?: number[];
  reserialized: string;
}

/**
 * Serializes like Java's compact toByteArray(): Java additionally sets the READ_ONLY flag
 * (bit 1) on compact doubles images; the rest of the bytes are the same.
 */
export function javaStyleBytes(sk: AnyQuantilesSketch<Item>): Uint8Array {
  if (sk instanceof QuantilesDoublesSketch) {
    const b = sk.serialize();
    b[3]! |= 0x02;
    return b;
  }
  return (sk as QuantilesSketch<string>).serialize(serde);
}

/**
 * Checks a sketch against Java's report for the same image.
 * Java's ranks, quantiles, CDF and PMF are compared with the emulation of Java's semantics.
 */
export function checkAgainstJava(sk: AnyQuantilesSketch<Item>, e: JavaDump, ctx: string): void {
  expect(sk.getN(), ctx).toBe(e.n);
  expect(sk.getK(), ctx).toBe(e.k);
  expect(sk.getNumRetained(), ctx).toBe(e.numRetained);
  expect(sk.isEmpty(), ctx).toBe(e.isEmpty);
  expect(sk.isEstimationMode(), ctx).toBe(e.isEstimationMode);
  if (!e.isEmpty) {
    expect(sk.getMinItem(), ctx).toBe(e.min);
    expect(sk.getMaxItem(), ctx).toBe(e.max);
    const iter = [...sk];
    expect(
      iter.map((x) => x.item),
      ctx,
    ).toEqual(e.iterItems);
    expect(
      iter.map((x) => x.weight),
      ctx,
    ).toEqual(e.iterWeights);
    const jv = javaSortedView(sk);
    expect(jv.items, ctx).toEqual(e.viewItems);
    expect(collapseEqualItems(jv.items, jv.cumWeights, jv.comparator), ctx).toEqual(
      collapseEqualItems(e.viewItems!, e.viewCumWeights!, jv.comparator),
    );
    expect(
      e.rankPoints!.map((p) => javaRank(jv, p, true)),
      ctx,
    ).toEqual(e.ranksIncl);
    expect(
      e.rankPoints!.map((p) => javaRank(jv, p, false)),
      ctx,
    ).toEqual(e.ranksExcl);
    expect(
      e.fractions!.map((r) => javaQuantile(jv, r, true)),
      ctx,
    ).toEqual(e.quantilesIncl);
    expect(
      e.fractions!.map((r) => javaQuantile(jv, r, false)),
      ctx,
    ).toEqual(e.quantilesExcl);
    expect(javaCDF(jv, e.splitPoints!, true), ctx).toEqual(e.cdfIncl);
    expect(javaCDF(jv, e.splitPoints!, false), ctx).toEqual(e.cdfExcl);
    expect(javaPMF(jv, e.splitPoints!, true), ctx).toEqual(e.pmfIncl);
    expect(javaPMF(jv, e.splitPoints!, false), ctx).toEqual(e.pmfExcl);
  }
  // Java's compact re-serialization equals ours (up to Java's READ_ONLY flag)
  expect(hex(javaStyleBytes(sk)), ctx).toBe(e.reserialized);
}
