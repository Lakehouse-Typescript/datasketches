/*
 * Sorted view of a quantiles sketch: items in ascending order with cumulative weights.
 * Port of C++ `quantiles_sorted_view`, shared by KLL, classic Quantiles and REQ sketches.
 *
 * Rank and quantile queries follow the DataSketches conventions:
 *  - inclusive (default): rank(q) = weight of items <= q; quantile(r) = smallest item whose
 *    inclusive normalized rank >= r.
 *  - exclusive: rank(q) = weight of items < q; quantile(r) = smallest item whose
 *    inclusive normalized rank > r.
 */

import { log2Floor } from './bits';
import { crLog } from './cr-math';
import type { Comparator } from './comparator';

export function checkRank(rank: number): void {
  if (!Number.isFinite(rank) || rank < 0 || rank > 1) {
    throw new RangeError(`Expected a normalized rank in [0, 1], got ${rank}`);
  }
}

function rankCount(queries: ArrayLike<unknown>): number {
  const length = queries.length;
  if (!Number.isSafeInteger(length) || length < 0 || length > 0xffffffff) {
    throw new RangeError('Expected a valid array length for ranks');
  }
  return length;
}

/** Preserve array holes without letting TypedArray.map coerce fractional ranks. @internal */
export function mapRanks<T>(items: ArrayLike<T>, rank: (item: T, length: number) => number): number[] {
  const length = rankCount(items);
  const ranks = new Array<number>(length);
  const array = Array.isArray(items);
  for (let i = 0; i < length; i++) {
    if (array && !(i in items)) continue;
    ranks[i] = rank(items[i]!, length);
  }
  return ranks;
}

/** Sorting can change the serialized sketch, so validate the whole request first. */
export function checkRanks(ranks: ArrayLike<number>): void {
  const length = rankCount(ranks);
  for (let i = 0; i < length; i++) checkRank(ranks[i]!);
}

/**
 * Convert before checking order. Distinct inputs may round to the same float32 value.
 * Sketches call this before building a view, since sorting can change serialized order.
 * @internal
 */
export function normalizeSplitPoints<T>(
  splitPoints: readonly T[],
  comparator: Comparator<T>,
  floatingPoint: boolean,
  normalizeQuery: ((item: T) => T) | null,
): readonly T[] {
  const n = splitPoints.length;
  if (normalizeQuery !== null) {
    const points = new Array<T>(n);
    for (let i = 0; i < n; i++) points[i] = normalizeQuery(splitPoints[i]!);
    splitPoints = points;
  }
  for (let i = 0; i < n; i++) {
    if (floatingPoint && Number.isNaN(splitPoints[i] as unknown as number)) {
      throw new RangeError('Values must not be NaN');
    }
    if (i < n - 1 && !(comparator(splitPoints[i]!, splitPoints[i + 1]!) < 0)) {
      throw new RangeError(
        floatingPoint
          ? 'Values must be unique and monotonically increasing'
          : 'Items must be unique and monotonically increasing',
      );
    }
  }
  return splitPoints;
}

/** @internal Converts a freshly computed CDF to bucket probabilities in place. */
export function cdfToPmf(buckets: number[]): number[] {
  for (let i = buckets.length - 1; i > 0; i--) buckets[i]! -= buckets[i - 1]!;
  return buckets;
}

/** One entry of a {@link QuantilesSortedView}. */
export interface SortedViewEntry<T> {
  /** The item. */
  item: T;
  /** Weight of this entry. */
  weight: number;
  /** Cumulative weight of all items up to and including (inclusive) or excluding this one. */
  cumulativeWeight: number;
}

const EMPTY_MESSAGE = 'operation is undefined for an empty sketch';

/**
 * Read-only sorted view of a quantiles sketch (KLL, classic Quantiles, REQ): the retained items
 * in ascending order with their cumulative weights. Obtain one with `sketch.getSortedView()`;
 * building it costs O(n log n) once, after which rank and quantile queries are binary searches.
 * Repeated queries against an unchanged sketch are faster through a view.
 * Rank queries and histogram boundaries use the sketch's item precision.
 */
export class QuantilesSortedView<T> {
  private readonly items: T[] = [];
  private readonly weights: number[] = []; // per-entry weights until converted, then cumulative
  private totalWeight = 0;
  private minAdded = false;
  private readonly comparator: Comparator<T>;
  private readonly floatingPoint: boolean;
  private readonly normalizeQuery: ((item: T) => T) | null;

  /**
   * @param comparator item ordering
   * @param floatingPoint whether items are floating point numbers (enables NaN checks)
   * @param normalizeQuery converts query items and split points to the stored precision
   */
  constructor(
    comparator: Comparator<T>,
    floatingPoint = false,
    normalizeQuery: ((item: T) => T) | null = null,
  ) {
    this.comparator = comparator;
    this.floatingPoint = floatingPoint;
    this.normalizeQuery = normalizeQuery;
  }

  /**
   * Adds a sorted run of items `src[start, end)` all having the given weight, merging it
   * (stably, after existing equal items) with what was added before.
   * @internal used by sketch implementations
   */
  add(src: ArrayLike<T>, start: number, end: number, weight: number): void {
    if (start >= end) return;
    const items = this.items;
    const weights = this.weights;
    const size = items.length;
    const first = this.minAdded ? 1 : 0; // Keep KLL's exact minimum at index zero.
    const cmp = this.comparator;
    if (size <= first || cmp(src[start]!, items[size - 1]!) >= 0) {
      for (let i = start; i < end; i++) {
        items.push(src[i]!);
        weights.push(weight);
      }
      return;
    }

    // Merge from the end so we can reuse both arrays without overwriting unread items.
    // Equal items from the new run go last, even at the boundary between runs.
    const prepend = cmp(src[end - 1]!, items[first]!) < 0;
    let i = size - 1;
    let j = end - 1;
    let k = size + (end - start);
    items.length = k;
    weights.length = k;
    while (i >= first && j >= start) {
      if (prepend || cmp(src[j]!, items[i]!) < 0) {
        items[--k] = items[i]!;
        weights[k] = weights[i--]!;
      } else {
        items[--k] = src[j--]!;
        weights[k] = weight;
      }
    }
    while (j >= start) {
      items[--k] = src[j--]!;
      weights[k] = weight;
    }
  }

  /**
   * Adds the exact minimum item with weight 1 (must be called before any `add`).
   * @internal
   */
  addMin(minItem: T): void {
    this.items.push(minItem);
    this.weights.push(1);
    this.minAdded = true;
  }

  /**
   * Converts per-entry weights to cumulative weights.
   * @internal
   */
  convertToCumulative(): void {
    let total = 0;
    const w = this.weights;
    for (let i = 0; i < w.length; i++) {
      total += w[i]!;
      w[i] = total;
    }
    this.totalWeight = total;
  }

  /**
   * Converts per-entry weights to cumulative weights, ensuring the exact maximum item is
   * present (used by sketches that track min/max separately, together with {@link addMin}).
   * @internal
   */
  convertToCumulativeWithMax(maxItem: T): void {
    if (this.minAdded) this.weights[1]!--;
    const last = this.items.length - 1;
    if (this.comparator(this.items[last]!, maxItem) < 0) {
      this.weights[last]!--;
      this.items.push(maxItem);
      this.weights.push(1);
    }
    this.convertToCumulative();
  }

  /** Number of entries. */
  size(): number {
    return this.items.length;
  }

  /** True if the view has no entries. */
  isEmpty(): boolean {
    return this.items.length === 0;
  }

  /** Total weight (the stream length N for an unweighted sketch). */
  getTotalWeight(): number {
    return this.totalWeight;
  }

  /** Item at the given index (ascending order). */
  getItem(index: number): T {
    return this.items[index]!;
  }

  /** Weight of the entry at the given index. */
  getWeight(index: number): number {
    return index === 0 ? this.weights[0]! : this.weights[index]! - this.weights[index - 1]!;
  }

  /** Cumulative weight at the given index, inclusive or exclusive of the entry itself. */
  getCumulativeWeight(index: number, inclusive = true): number {
    return inclusive ? this.weights[index]! : this.weights[index]! - this.getWeight(index);
  }

  /** Items in ascending order (a copy). */
  getItems(): T[] {
    return this.items.slice();
  }

  /** Cumulative weights aligned with {@link getItems} (a copy). */
  getCumulativeWeights(): number[] {
    return this.weights.slice();
  }

  /** Normalized rank of the given item. */
  getRank(item: T, inclusive = true): number {
    if (this.items.length === 0) throw new Error(EMPTY_MESSAGE);
    return this.getRankForNormalizedItem(
      this.normalizeQuery === null ? item : this.normalizeQuery(item),
      inclusive,
    );
  }

  /** @internal Looks up a query item already converted to the stored precision. */
  getRankForNormalizedItem(item: T, inclusive: boolean): number {
    const idx = inclusive ? this.upperBoundItem(item) : this.lowerBoundItem(item);
    if (idx === 0) return 0;
    return this.weights[idx - 1]! / this.totalWeight;
  }

  /** Normalized ranks in input order. Repeated items and typed arrays are supported. */
  getRanks(items: ArrayLike<T>, inclusive = true): number[] {
    if (this.items.length === 0) {
      throw new Error(EMPTY_MESSAGE);
    }
    return QuantilesSortedView.ranksFromView(items, inclusive, this.normalizeQuery, () => this);
  }

  /** @internal Defer sorting until the first query item has been normalized. */
  static ranksFromView<T>(
    items: ArrayLike<T>,
    inclusive: boolean,
    normalize: ((item: T) => T) | null,
    getView: () => QuantilesSortedView<T>,
  ): number[] {
    let view: QuantilesSortedView<T> | undefined;
    let cursor = 0;
    let scan = false;
    return mapRanks(items, (item, length) => {
      const value = normalize === null ? item : normalize(item);
      if (view === undefined) {
        view = getView();
        scan = length >= 16 && length * 2 >= view.items.length;
      }
      // The cursor counts included items. If the last one no longer qualifies,
      // the rank went backwards. Use binary searches for the rest of the batch.
      if (scan && cursor > 0 && !view.included(cursor - 1, value, inclusive)) {
        scan = false;
      }
      if (!scan) {
        return view.getRankForNormalizedItem(value, inclusive);
      }
      while (cursor < view.items.length && view.included(cursor, value, inclusive)) {
        cursor++;
      }
      return cursor === 0 ? 0 : view.weights[cursor - 1]! / view.totalWeight;
    });
  }

  private included(index: number, item: T, inclusive: boolean): boolean {
    const retained = this.items[index]!;
    return inclusive ? !(this.comparator(item, retained) < 0) : this.comparator(retained, item) < 0;
  }

  /** Quantile (item) at the given normalized rank in [0, 1]. */
  getQuantile(rank: number, inclusive = true): T {
    if (this.items.length === 0) throw new Error(EMPTY_MESSAGE);
    checkRank(rank);
    const x = rank * this.totalWeight;
    const weight = Math.trunc(inclusive ? Math.ceil(x) : x);
    const idx = inclusive ? this.lowerBoundWeight(weight) : this.upperBoundWeight(weight);
    if (idx === this.items.length) return this.items[this.items.length - 1]!;
    return this.items[idx]!;
  }

  /** Quantiles in input order, including repeated ranks and typed arrays. */
  getQuantiles(ranks: ArrayLike<number>, inclusive = true): T[] {
    if (this.items.length === 0) throw new Error(EMPTY_MESSAGE);
    const length = rankCount(ranks);
    const result = new Array<T>(length);
    const n = this.items.length;
    if (length < 16 || length * 2 < n) {
      for (let i = 0; i < length; i++) result[i] = this.getQuantile(ranks[i]!, inclusive);
      return result;
    }
    let cursor = 0;
    let previous = 0;
    // For dense percentile grids, walk the cumulative weights once. Switch back
    // to binary search on the first decrease, without rereading the input.
    for (let i = 0; i < length; i++) {
      const rank = ranks[i]!;
      checkRank(rank);
      if (rank < previous) {
        result[i] = this.getQuantile(rank, inclusive);
        for (let j = i + 1; j < length; j++) result[j] = this.getQuantile(ranks[j]!, inclusive);
        break;
      }
      previous = rank;
      const x = rank * this.totalWeight;
      const weight = inclusive ? Math.ceil(x) : Math.trunc(x);
      while (
        cursor < n - 1 &&
        (inclusive ? this.weights[cursor]! < weight : this.weights[cursor]! <= weight)
      ) {
        cursor++;
      }
      result[i] = this.items[cursor]!;
    }
    return result;
  }

  /**
   * Cumulative distribution: normalized ranks of each split point, followed by 1.
   * Split points must be unique and monotonically increasing.
   */
  getCDF(splitPoints: readonly T[], inclusive = true): number[] {
    if (this.items.length === 0) throw new Error(EMPTY_MESSAGE);
    const points = normalizeSplitPoints(
      splitPoints,
      this.comparator,
      this.floatingPoint,
      this.normalizeQuery,
    );
    return this.getCDFForNormalizedSplits(points, inclusive);
  }

  /** @internal Computes ranks for normalized, validated split points. */
  getCDFForNormalizedSplits(splitPoints: readonly T[], inclusive: boolean): number[] {
    const ranks = new Array<number>(splitPoints.length + 1);
    // Both sequences are sorted. Walk the items once for dense histograms.
    const n = this.items.length;
    if (splitPoints.length * (1 + log2Floor(n)) >= n + splitPoints.length) {
      let cursor = 0;
      for (let i = 0; i < splitPoints.length; i++) {
        const split = splitPoints[i]!;
        while (cursor < n) {
          const order = this.comparator(this.items[cursor]!, split);
          if (inclusive ? order > 0 : order >= 0) break;
          cursor++;
        }
        ranks[i] = cursor === 0 ? 0 : this.weights[cursor - 1]! / this.totalWeight;
      }
    } else {
      for (let i = 0; i < splitPoints.length; i++) {
        ranks[i] = this.getRankForNormalizedItem(splitPoints[i]!, inclusive);
      }
    }
    ranks[splitPoints.length] = 1;
    return ranks;
  }

  /**
   * Probability mass of each interval defined by the split points (length = splitPoints + 1).
   */
  getPMF(splitPoints: readonly T[], inclusive = true): number[] {
    return cdfToPmf(this.getCDF(splitPoints, inclusive));
  }

  /** Iterates entries in ascending order with inclusive cumulative weights. */
  *[Symbol.iterator](): IterableIterator<SortedViewEntry<T>> {
    for (let i = 0; i < this.items.length; i++) {
      yield { item: this.items[i]!, weight: this.getWeight(i), cumulativeWeight: this.weights[i]! };
    }
  }

  /** first index with items[i] > item */
  private upperBoundItem(item: T): number {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.comparator(item, this.items[mid]!) < 0) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** first index with items[i] >= item */
  private lowerBoundItem(item: T): number {
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.comparator(this.items[mid]!, item) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** first index with cumWeight >= w */
  private lowerBoundWeight(w: number): number {
    let lo = 0;
    let hi = this.weights.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.weights[mid]! < w) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** first index with cumWeight > w */
  private upperBoundWeight(w: number): number {
    let lo = 0;
    let hi = this.weights.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (w < this.weights[mid]!) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
}

/** Minimal interface of a quantiles sketch for the Kolmogorov-Smirnov test. */
export interface KolmogorovSmirnovSketch<T> {
  getSortedView(): QuantilesSortedView<T>;
  getN(): number;
  getNumRetained(): number;
  getNormalizedRankError(pmf: boolean): number;
}

// The maximum CDF gap can only grow. Boolean tests may stop at the first rejection.
function scanDelta<T>(
  sketch1: KolmogorovSmirnovSketch<T>,
  sketch2: KolmogorovSmirnovSketch<T>,
  comparator: Comparator<T>,
  threshold: number,
): number {
  const view1 = sketch1.getSortedView();
  const view2 = sketch2.getSortedView();
  const n1 = sketch1.getN();
  const n2 = sketch2.getN();
  const s1 = view1.size();
  const s2 = view2.size();
  let i1 = 0;
  let i2 = 0;
  let delta = 0;
  while (i1 < s1 && i2 < s2) {
    const w1 = view1.getCumulativeWeight(i1, false) / n1;
    const w2 = view2.getCumulativeWeight(i2, false) / n2;
    delta = Math.max(delta, Math.abs(w1 - w2));
    if (delta > threshold) return delta;
    const a = view1.getItem(i1);
    const b = view2.getItem(i2);
    const order = comparator(a, b);
    if (order < 0) i1++;
    else if (order > 0) i2++;
    else {
      // Unlike the C++ entry-by-entry walk, compare only complete CDF jumps at ties.
      do i1++;
      while (i1 < s1 && comparator(a, view1.getItem(i1)) === 0);
      do i2++;
      while (i2 < s2 && comparator(b, view2.getItem(i2)) === 0);
    }
  }
  const w1 = i1 === s1 ? 1 : view1.getCumulativeWeight(i1, false) / n1;
  const w2 = i2 === s2 ? 1 : view2.getCumulativeWeight(i2, false) / n2;
  return Math.max(delta, Math.abs(w1 - w2));
}

/**
 * Kolmogorov-Smirnov test between two quantiles sketches of the same type.
 * Port of C++ `kolmogorov_smirnov`.
 */
export const KolmogorovSmirnov = {
  /** Raw delta area between the two empirical CDFs. */
  delta<T>(
    sketch1: KolmogorovSmirnovSketch<T>,
    sketch2: KolmogorovSmirnovSketch<T>,
    comparator: Comparator<T>,
  ): number {
    return scanDelta(sketch1, sketch2, comparator, Infinity);
  },

  /** Delta threshold adjusted by the rank error of both sketches, at significance level p. */
  threshold<T>(sketch1: KolmogorovSmirnovSketch<T>, sketch2: KolmogorovSmirnovSketch<T>, p: number): number {
    if (!Number.isFinite(p) || p <= 0 || p >= 1) {
      throw new RangeError('Expected significance level in (0, 1)');
    }
    const r1 = sketch1.getNumRetained();
    const r2 = sketch2.getNumRetained();
    // Halving a subnormal probability may round to zero.
    const logHalfP = p < 2 ** -1021 ? crLog(p) - Math.LN2 : crLog(0.5 * p);
    const alphaFactor = Math.sqrt(-0.5 * logHalfP);
    const deltaAreaThreshold = alphaFactor * Math.sqrt((r1 + r2) / (r1 * r2));
    const eps1 = sketch1.getNormalizedRankError(false);
    const eps2 = sketch2.getNormalizedRankError(false);
    return deltaAreaThreshold + eps1 + eps2;
  },

  /**
   * Returns true if the null hypothesis (both sketches come from the same distribution)
   * is rejected at significance level p.
   */
  test<T>(
    sketch1: KolmogorovSmirnovSketch<T>,
    sketch2: KolmogorovSmirnovSketch<T>,
    p: number,
    comparator: Comparator<T>,
  ): boolean {
    const threshold = KolmogorovSmirnov.threshold(sketch1, sketch2, p);
    return scanDelta(sketch1, sketch2, comparator, threshold) > threshold;
  },
};
