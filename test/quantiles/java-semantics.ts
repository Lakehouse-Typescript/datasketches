/*
 * Emulation of the query semantics of datasketches-java's classic Quantiles sketches, used to
 * compare the TypeScript port (which follows the C++ library) with Java exactly.
 *
 * Java and current C++ both include the exact min and max items in the sorted view.
 * Java rounds the natural rank to 1e-7 before taking ceil (inclusive) or floor (exclusive)
 * when n <= 1e7 (QuantilesUtil.getNaturalRank). C++ computes ceil(rank * n) directly.
 * For n = 100 and rank 0.14, 0.14 * 100 = 14.000000000000002, so C++ looks for
 * cumulative weight 15 and Java for 14.
 */
import { expect } from 'vitest';
import type { Comparator } from '../../src/common/comparator';
import type { QuantilesSortedView } from '../../src/common/quantiles-sorted-view';
import { StringSerDe } from '../../src/common/serde';
import { QuantilesDoublesSketch, QuantilesSketch, type AnyQuantilesSketch } from '../../src/quantiles/index';

type Item = number | string;
const serde = new StringSerDe();
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

/** QuantilesUtil.tailRoundingFactor */
export const TAIL_ROUNDING_FACTOR = 1e7;

/** QuantilesUtil.getNaturalRank */
export function javaNaturalRank(rank: number, n: number, inclusive: boolean): number {
  let naturalRank = rank * n;
  if (n <= TAIL_ROUNDING_FACTOR) {
    naturalRank = Math.round(naturalRank * TAIL_ROUNDING_FACTOR) / TAIL_ROUNDING_FACTOR;
  }
  return inclusive ? Math.ceil(naturalRank) : Math.floor(naturalRank);
}

/** Java getQuantile: first entry with cumulative weight >= (inclusive) or > (exclusive) the natural rank. */
function javaQuantile<T>(view: QuantilesSortedView<T>, rank: number, inclusive: boolean): T {
  const nr = javaNaturalRank(rank, view.getTotalWeight(), inclusive);
  for (let i = 0; i < view.size(); i++) {
    const w = view.getCumulativeWeight(i);
    if (inclusive ? w >= nr : w > nr) {
      return view.getItem(i);
    }
  }
  return view.getItem(view.size() - 1);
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
 * Only the natural rank rounding for quantiles needs emulation.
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
    const view = sk.getSortedView();
    const comparator = sk.getComparator();
    const items = view.getItems();
    expect(items, ctx).toEqual(e.viewItems);
    expect(collapseEqualItems(items, view.getCumulativeWeights(), comparator), ctx).toEqual(
      collapseEqualItems(e.viewItems!, e.viewCumWeights!, comparator),
    );
    expect(
      e.rankPoints!.map((p) => sk.getRank(p, true)),
      ctx,
    ).toEqual(e.ranksIncl);
    expect(
      e.rankPoints!.map((p) => sk.getRank(p, false)),
      ctx,
    ).toEqual(e.ranksExcl);
    expect(
      e.fractions!.map((r) => javaQuantile(view, r, true)),
      ctx,
    ).toEqual(e.quantilesIncl);
    expect(
      e.fractions!.map((r) => javaQuantile(view, r, false)),
      ctx,
    ).toEqual(e.quantilesExcl);
    expect(sk.getCDF(e.splitPoints!, true), ctx).toEqual(e.cdfIncl);
    expect(sk.getCDF(e.splitPoints!, false), ctx).toEqual(e.cdfExcl);
    expect(sk.getPMF(e.splitPoints!, true), ctx).toEqual(e.pmfIncl);
    expect(sk.getPMF(e.splitPoints!, false), ctx).toEqual(e.pmfExcl);
  }
  // Java's compact re-serialization equals ours (up to Java's READ_ONLY flag)
  expect(hex(javaStyleBytes(sk)), ctx).toBe(e.reserialized);
}
