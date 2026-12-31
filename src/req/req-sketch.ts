/*
 * Relative Error Quantiles (REQ) sketch, generic over the item type.
 * Ported from datasketches-cpp req/include/req_sketch.hpp and req_sketch_impl.hpp
 * (cross-checked with datasketches-java req/ReqSketch.java and ReqSerDe.java).
 * The binary format is compatible with C++ req_sketch<T> and Java ReqSketch (floats).
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { Comparator } from '../common/comparator';
import {
  checkRank,
  checkRanks,
  checkSplitPoints,
  mapRanks,
  QuantilesSortedView,
} from '../common/quantiles-sorted-view';
import { defaultRandom, type RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import { genericItemOps, requireSerDe, type ItemOps } from '../kll/item-ops';
import { REQ_INIT_NUM_SECTIONS, REQ_MAX_K, REQ_MIN_K, ReqCompactor } from './req-compactor';

/** Constants of the REQ sketch family. */
export const ReqConstants = {
  /** Default value of parameter k (12). */
  DEFAULT_K: 12,
  /** Minimum value of parameter k (4). */
  MIN_K: REQ_MIN_K,
  /** Maximum value of parameter k (1024). */
  MAX_K: REQ_MAX_K,
  /** Initial number of sections of a compactor (3). */
  INIT_NUM_SECTIONS: REQ_INIT_NUM_SECTIONS,
} as const;

/** One retained item of a REQ sketch with its weight, as produced by iteration. */
export interface ReqSketchEntry<T> {
  /** The retained item. */
  item: T;
  /** Weight of the item: the number of stream items it represents (a power of 2). */
  weight: number;
}

const SERIAL_VERSION = 1;
const FAMILY = 17;
const PREAMBLE_SIZE_BYTES = 8;
const FLAG_IS_EMPTY = 1 << 2;
const FLAG_IS_HIGH_RANK = 1 << 3;
const FLAG_RAW_ITEMS = 1 << 4;
const FLAG_IS_LEVEL_ZERO_SORTED = 1 << 5;
const FIXED_RSE_FACTOR = 0.084;
const RELATIVE_RSE_FACTOR = Math.sqrt(0.0512 / REQ_INIT_NUM_SECTIONS);
const EMPTY_MESSAGE = 'operation is undefined for an empty sketch';

/**
 * Adjusts k as the reference does: odd values are rounded down to even, and values below 4 become 4.
 * @throws RangeError if k is not an integer in [0, 1024]
 */
function adjustK(k: number): number {
  if (!Number.isInteger(k) || k < 0 || k > REQ_MAX_K) {
    throw new RangeError(`K must be an integer <= ${REQ_MAX_K}: ${k}`);
  }
  return Math.max(k & -2, REQ_MIN_K);
}

function isExactRank(k: number, numLevels: number, rank: number, n: number, hra: boolean): boolean {
  const baseCap = k * REQ_INIT_NUM_SECTIONS;
  if (numLevels === 1 || n <= baseCap) return true;
  const exactRankThresh = baseCap / n;
  return (hra && rank >= 1 - exactRankThresh) || (!hra && rank <= exactRankThresh);
}

function getRankLB(
  k: number,
  numLevels: number,
  rank: number,
  numStdDev: number,
  n: number,
  hra: boolean,
): number {
  if (isExactRank(k, numLevels, rank, n, hra)) return rank;
  const relative = (RELATIVE_RSE_FACTOR / k) * (hra ? 1 - rank : rank);
  const fixed = FIXED_RSE_FACTOR / k;
  const lbRel = rank - numStdDev * relative;
  const lbFix = rank - numStdDev * fixed;
  return Math.max(lbRel, lbFix);
}

function getRankUB(
  k: number,
  numLevels: number,
  rank: number,
  numStdDev: number,
  n: number,
  hra: boolean,
): number {
  if (isExactRank(k, numLevels, rank, n, hra)) return rank;
  const relative = (RELATIVE_RSE_FACTOR / k) * (hra ? 1 - rank : rank);
  const fixed = FIXED_RSE_FACTOR / k;
  const ubRel = rank + numStdDev * relative;
  const ubFix = rank + numStdDev * fixed;
  return Math.min(ubRel, ubFix);
}

/**
 * Common implementation of all REQ sketch variants ({@link ReqSketch}, {@link ReqFloatsSketch},
 * {@link ReqIntsSketch}).
 *
 * The Relative Error Quantiles sketch gives rank estimates whose error is relative to the rank (in HRA,
 * high rank accuracy, mode: relative to 1 - rank), so that the extreme tail of the distribution is
 * estimated very accurately. With `inclusive = true` (the default) the rank of an item is the fraction of
 * the stream that is less than or equal to it; with `inclusive = false` the fraction that is strictly less.
 *
 * @typeParam T - item type
 */
export abstract class ReqSketchBase<T> implements Iterable<ReqSketchEntry<T>> {
  /** @internal */
  protected readonly comparator: Comparator<T>;
  /** @internal */
  protected readonly random: RandomSource;
  /** @internal */
  protected readonly ops: ItemOps<T>;
  /** @internal */
  protected k: number;
  /** @internal */
  protected hra: boolean;
  /** @internal */
  protected maxNomSize = 0;
  /** @internal */
  protected numRetained = 0;
  /** @internal */
  protected n = 0;
  /** @internal */
  protected compactors: ReqCompactor<T>[] = [];
  /** @internal */
  protected minItem: T | undefined = undefined;
  /** @internal */
  protected maxItem: T | undefined = undefined;
  private sortedView: QuantilesSortedView<T> | null = null;

  /** @internal */
  protected constructor(
    k: number,
    hra: boolean,
    comparator: Comparator<T>,
    random: RandomSource,
    ops: ItemOps<T>,
  ) {
    if (typeof comparator !== 'function') throw new TypeError('comparator must be a function');
    this.k = adjustK(k);
    this.hra = hra;
    this.comparator = comparator;
    this.random = random;
    this.ops = ops;
    this.grow();
  }

  /** Parameter k (even, 4..1024), which controls the accuracy and size of the sketch. */
  getK(): number {
    return this.k;
  }

  /** True if the sketch is in high rank accuracy mode (accurate for ranks close to 1). */
  isHRA(): boolean {
    return this.hra;
  }

  /** True if the sketch has not seen any items. */
  isEmpty(): boolean {
    return this.n === 0;
  }

  /** Length of the input stream. */
  getN(): number {
    return this.n;
  }

  /** Number of items retained by the sketch. */
  getNumRetained(): number {
    return this.numRetained;
  }

  /** True if the sketch has compacted items, so that queries are approximate. */
  isEstimationMode(): boolean {
    return this.compactors.length > 1;
  }

  /** The comparator that orders the items. */
  getComparator(): Comparator<T> {
    return this.comparator;
  }

  /**
   * Updates the sketch with an item. NaN items are ignored.
   * @throws RangeError if the stream length would exceed 2^53 - 1
   */
  update(item: T): void {
    const v = this.ops.normalizeUpdate(item);
    if (v !== v) return; // NaN
    if (this.n === Number.MAX_SAFE_INTEGER) throw new RangeError('n would exceed 2^53 - 1');
    const c0 = this.compactors[0]!;
    c0.reserve(); // first, so that a failure leaves the sketch unchanged
    if (this.n === 0) {
      this.minItem = v;
      this.maxItem = v;
    } else {
      if (this.comparator(v, this.minItem!) < 0) this.minItem = v;
      if (this.comparator(this.maxItem!, v) < 0) this.maxItem = v;
    }
    c0.append(v);
    ++this.numRetained;
    ++this.n;
    this.sortedView = null;
    if (this.numRetained >= this.maxNomSize) this.compress();
  }

  /**
   * Merges another sketch of the same variant into this one.
   * @throws RangeError if one sketch is in HRA mode and the other is not
   * @throws Error if the sketches are of incompatible variants
   */
  merge(other: ReqSketchBase<T>): void {
    if (!(other instanceof ReqSketchBase)) throw new TypeError('other must be a REQ sketch');
    if (other.ops !== this.ops) throw new Error('incompatible REQ sketch variants cannot be merged');
    if (this.isHRA() !== other.isHRA()) throw new RangeError('merging HRA and LRA is not valid');
    if (other.isEmpty()) return;
    if (other.n > Number.MAX_SAFE_INTEGER - this.n) throw new RangeError('n would exceed 2^53 - 1');
    this.sortedView = null;
    // grow until this has at least as many compactors as other
    while (this.compactors.length < other.compactors.length) this.grow();
    if (this.isEmpty()) {
      this.minItem = other.minItem;
      this.maxItem = other.maxItem;
    } else {
      if (this.comparator(other.minItem!, this.minItem!) < 0) this.minItem = other.minItem;
      if (this.comparator(this.maxItem!, other.maxItem!) < 0) this.maxItem = other.maxItem;
    }
    // merge the items in all height compactors
    const otherLevels = other.compactors.length;
    for (let i = 0; i < otherLevels; ++i) this.compactors[i]!.merge(other.compactors[i]!);
    this.n += other.n;
    this.updateMaxNomSize();
    this.updateNumRetained();
    if (this.numRetained >= this.maxNomSize) this.compress();
  }

  /** Allocates the initial storage of the lowest compactor (optional; otherwise done on first use). */
  reserve(): void {
    this.compactors[0]!.reserve();
  }

  /**
   * The smallest item seen (exact).
   * @throws Error if the sketch is empty
   */
  getMinItem(): T {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    return this.minItem!;
  }

  /**
   * The largest item seen (exact).
   * @throws Error if the sketch is empty
   */
  getMaxItem(): T {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    return this.maxItem!;
  }

  /**
   * Approximate normalized rank of the given item.
   * @param item - the item
   * @param inclusive - if true, the weight of the item itself is included
   * @throws Error if the sketch is empty
   */
  getRank(item: T, inclusive = true): number {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    const v = this.ops.normalizeQuery(item);
    let weight = 0;
    for (const compactor of this.compactors) weight += compactor.computeWeight(v, inclusive);
    return weight / this.n;
  }

  /**
   * Approximate normalized ranks in input order. Returns a plain number array even for typed arrays.
   * @throws Error if the sketch is empty
   */
  getRanks(items: ArrayLike<T>, inclusive = true): number[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    // For large batches, search one sorted view instead of every compactor for each item.
    if (this.sortedView === null && items.length < this.numRetained) {
      return mapRanks(items, (item) => this.getRank(item, inclusive));
    }
    return mapRanks(items, (item) => {
      const value = this.ops.normalizeQuery(item);
      return this.setupSortedView().getRank(value, inclusive);
    });
  }

  /**
   * Approximation of the probability mass function: the fractions of the stream in the intervals
   * defined by the split points. The result has `splitPoints.length + 1` entries.
   * @param splitPoints - unique, monotonically increasing items
   * @param inclusive - if true, each interval includes its upper split point; otherwise its lower one
   * @throws Error if the sketch is empty
   * @throws RangeError if the split points are not unique and increasing (or contain NaN)
   */
  getPMF(splitPoints: readonly T[], inclusive = true): number[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    const points = this.normalizeSplitPoints(splitPoints);
    return this.setupSortedView().getPMF(points, inclusive);
  }

  /**
   * Approximation of the cumulative distribution function: the normalized ranks of the split points,
   * followed by 1. The result has `splitPoints.length + 1` entries.
   * @throws Error if the sketch is empty
   * @throws RangeError if the split points are not unique and increasing (or contain NaN)
   */
  getCDF(splitPoints: readonly T[], inclusive = true): number[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    const points = this.normalizeSplitPoints(splitPoints);
    return this.setupSortedView().getCDF(points, inclusive);
  }

  /**
   * Approximate quantile: the item at the given normalized rank.
   * @param rank - normalized rank in [0, 1]
   * @param inclusive - if true, the smallest item whose inclusive rank is >= rank; otherwise the smallest
   *   item whose inclusive rank is > rank
   * @throws Error if the sketch is empty
   * @throws RangeError if the rank is not in [0, 1]
   */
  getQuantile(rank: number, inclusive = true): T {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    if (this.sortedView === null) checkRank(rank);
    return this.setupSortedView().getQuantile(rank, inclusive);
  }

  /**
   * Approximate quantiles at the given normalized ranks.
   * @throws Error if the sketch is empty
   * @throws RangeError if a rank is not in [0, 1]
   */
  getQuantiles(ranks: ArrayLike<number>, inclusive = true): T[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    if (this.sortedView === null) checkRanks(ranks);
    return this.setupSortedView().getQuantiles(ranks, inclusive);
  }

  /**
   * Approximate lower bound of the true rank, given an estimated rank.
   * @param rank - estimated normalized rank
   * @param numStdDev - number of standard deviations (1, 2 or 3 for about 68%, 95% or 99% confidence)
   */
  getRankLowerBound(rank: number, numStdDev: number): number {
    return getRankLB(this.k, this.compactors.length, rank, numStdDev, this.n, this.hra);
  }

  /**
   * Approximate upper bound of the true rank, given an estimated rank.
   * @param rank - estimated normalized rank
   * @param numStdDev - number of standard deviations (1, 2 or 3 for about 68%, 95% or 99% confidence)
   */
  getRankUpperBound(rank: number, numStdDev: number): number {
    return getRankUB(this.k, this.compactors.length, rank, numStdDev, this.n, this.hra);
  }

  /**
   * A priori relative standard error of the rank estimate (one standard deviation).
   * @param k - parameter k
   * @param rank - normalized rank
   * @param hra - high rank accuracy mode
   * @param n - stream length
   */
  static getRSE(k: number, rank: number, hra: boolean, n: number): number {
    return getRankUB(k, 2, rank, 1, n, hra) - rank;
  }

  /**
   * Not supported by the REQ sketch (as in the reference implementations), whose error depends on the rank:
   * use {@link getRankLowerBound}, {@link getRankUpperBound} or {@link ReqSketchBase.getRSE}.
   * @throws Error always
   */
  getNormalizedRankError(_pmf: boolean): number {
    throw new Error(
      'getNormalizedRankError is not supported by the REQ sketch; use getRSE or the rank bounds',
    );
  }

  /**
   * Sorted view of the retained items with their cumulative weights.
   * Has the side effect of sorting the lowest compactor of the sketch.
   */
  getSortedView(): QuantilesSortedView<T> {
    const c0 = this.compactors[0]!;
    if (!c0.sorted) c0.sort(); // allow this side effect
    const view = new QuantilesSortedView<T>(this.comparator, this.ops.floatingPoint);
    for (const c of this.compactors) {
      if (c.numItems > 0) view.add(c.items!, c.begin(), c.end(), 2 ** c.lgWeight);
    }
    view.convertToCumulative();
    return view;
  }

  /** Iterates over the retained items with their weights, compactor by compactor. */
  *[Symbol.iterator](): IterableIterator<ReqSketchEntry<T>> {
    for (const c of this.compactors) {
      if (c.numItems === 0) continue;
      const weight = 2 ** c.lgWeight;
      const items = c.items!;
      const end = c.end();
      for (let i = c.begin(); i < end; i++) yield { item: items[i]!, weight };
    }
  }

  /**
   * Human-readable summary of the sketch.
   * @param printLevels - include the capacity and size of each compactor
   * @param printItems - include the retained items
   */
  toString(printLevels = false, printItems = false): string {
    const lines: string[] = [];
    lines.push('### REQ sketch summary:');
    lines.push(`   K              : ${this.k}`);
    lines.push(`   High Rank Acc  : ${this.hra}`);
    lines.push(`   Empty          : ${this.isEmpty()}`);
    lines.push(`   Estimation mode: ${this.isEstimationMode()}`);
    lines.push(`   Sorted         : ${this.compactors[0]!.sorted}`);
    lines.push(`   N              : ${this.n}`);
    lines.push(`   Levels         : ${this.compactors.length}`);
    lines.push(`   Retained items : ${this.numRetained}`);
    lines.push(`   Capacity items : ${this.maxNomSize}`);
    if (!this.isEmpty()) {
      lines.push(`   Min item      : ${String(this.minItem)}`);
      lines.push(`   Max item      : ${String(this.maxItem)}`);
    }
    lines.push('### End sketch summary');
    if (printLevels) {
      lines.push('### REQ sketch levels:');
      lines.push('   index: nominal capacity, actual size');
      this.compactors.forEach((c, i) => lines.push(`   ${i}: ${c.getNomCapacity()}, ${c.numItems}`));
      lines.push('### End sketch levels');
    }
    if (printItems) {
      lines.push('### REQ sketch data:');
      this.compactors.forEach((c, level) => {
        lines.push(` level ${level}: `);
        for (let i = c.begin(); i < c.end(); i++) lines.push(`   ${String(c.items![i])}`);
      });
      lines.push('### End sketch data');
    }
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------------------------------------
  // serialization

  /** @internal */
  protected serializedSizeBytes(serde: SerDe<T> | undefined): number {
    let size = PREAMBLE_SIZE_BYTES;
    if (this.isEmpty()) return size;
    const ops = this.ops;
    if (this.isEstimationMode())
      size += 8 + ops.sizeOf(this.minItem!, serde) + ops.sizeOf(this.maxItem!, serde);
    if (this.n <= REQ_MIN_K) {
      // raw items, without a compactor header
      const c0 = this.compactors[0]!;
      for (let i = c0.begin(); i < c0.end(); i++) size += ops.sizeOf(c0.items![i]!, serde);
    } else {
      for (const c of this.compactors) size += c.serializedSizeBytes(serde);
    }
    return size;
  }

  /** @internal */
  protected serializeWith(serde: SerDe<T> | undefined): Uint8Array {
    const out = new ByteWriter(this.ops.fixedItemSize > 0 ? this.serializedSizeBytes(serde) : 64);
    const isEmpty = this.isEmpty();
    const estimation = this.isEstimationMode();
    out.u8(estimation ? 4 : 2); // preamble ints
    out.u8(SERIAL_VERSION);
    out.u8(FAMILY);
    const rawItems = this.n <= REQ_MIN_K;
    const c0 = this.compactors[0]!;
    out.u8(
      (isEmpty ? FLAG_IS_EMPTY : 0) |
        (this.hra ? FLAG_IS_HIGH_RANK : 0) |
        (rawItems ? FLAG_RAW_ITEMS : 0) |
        (c0.sorted ? FLAG_IS_LEVEL_ZERO_SORTED : 0),
    );
    out.u16(this.k);
    out.u8(isEmpty ? 0 : this.compactors.length);
    const numRawItems = rawItems ? this.n : 0;
    out.u8(numRawItems);
    if (isEmpty) return out.toBytes();
    if (estimation) {
      out.u64n(this.n);
      this.ops.write(out, [this.minItem!, this.maxItem!], 0, 2, serde);
    }
    if (rawItems) {
      this.ops.write(out, c0.items!, c0.begin(), c0.begin() + numRawItems, serde);
    } else {
      for (const c of this.compactors) c.serialize(out, serde);
    }
    return out.toBytes();
  }

  /**
   * Replaces the state of this (freshly constructed) sketch with the deserialized image.
   * @internal
   */
  protected loadFrom(bytes: Uint8Array, serde: SerDe<T> | undefined): void {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
    const input = new ByteReader(bytes);
    input.need(PREAMBLE_SIZE_BYTES, 'REQ preamble');
    const preambleInts = input.u8();
    const serialVersion = input.u8();
    const familyId = input.u8();
    const flags = input.u8();
    const k = input.u16();
    const numLevels = input.u8();
    const numRawItems = input.u8();

    if (k < REQ_MIN_K || k > REQ_MAX_K || (k & 1) !== 0) {
      throw new SketchFormatError(
        `Possible corruption: k must be even and in the range [${REQ_MIN_K}, ${REQ_MAX_K}]: ${k}`,
      );
    }
    const expectedPreambleInts = numLevels > 1 ? 4 : 2;
    if (preambleInts !== expectedPreambleInts) {
      throw new SketchFormatError(
        `Possible corruption: preamble ints must be ${expectedPreambleInts}, got ${preambleInts}`,
      );
    }
    if (serialVersion !== SERIAL_VERSION) {
      throw new SketchFormatError(
        `Possible corruption: serial version mismatch: expected ${SERIAL_VERSION}, got ${serialVersion}`,
      );
    }
    if (familyId !== FAMILY) {
      throw new SketchFormatError(
        `Possible corruption: family mismatch: expected ${FAMILY}, got ${familyId}`,
      );
    }

    const hra = (flags & FLAG_IS_HIGH_RANK) !== 0;
    this.k = k;
    this.hra = hra;
    this.n = 0;
    this.minItem = undefined;
    this.maxItem = undefined;
    this.compactors = [];
    this.sortedView = null;
    if ((flags & FLAG_IS_EMPTY) !== 0) {
      this.grow();
      this.updateNumRetained();
      return;
    }

    const rawItems = (flags & FLAG_RAW_ITEMS) !== 0;
    // a non-empty sketch has at least one compactor, and raw items fit in one
    if (numLevels === 0 || numLevels > 64 || (rawItems && numLevels !== 1)) {
      throw new SketchFormatError(
        `Possible corruption: number of levels ${numLevels}${rawItems ? ' with raw items' : ''}`,
      );
    }
    const isLevel0Sorted = (flags & FLAG_IS_LEVEL_ZERO_SORTED) !== 0;
    const ops = this.ops;
    let n = 1;
    let minItem: T | undefined;
    let maxItem: T | undefined;
    if (numLevels > 1) {
      const n64 = input.u64();
      if (n64 > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new SketchFormatError(`n exceeds the supported maximum of 2^53 - 1: ${n64}`);
      }
      n = Number(n64);
      const minMax = ops.alloc(2);
      ops.read(input, 2, minMax, 0, serde);
      minItem = minMax[0]!;
      maxItem = minMax[1]!;
    }

    const compactors: ReqCompactor<T>[] = [];
    if (rawItems) {
      compactors.push(
        ReqCompactor.deserializeRaw(
          input,
          serde,
          this.comparator,
          ops,
          this.random,
          isLevel0Sorted,
          k,
          numRawItems,
          hra,
        ),
      );
    } else {
      for (let i = 0; i < numLevels; ++i) {
        compactors.push(
          ReqCompactor.deserialize(
            input,
            serde,
            this.comparator,
            ops,
            this.random,
            i === 0 ? isLevel0Sorted : true,
            hra,
            k,
            i,
          ),
        );
      }
    }
    if (numLevels > 1) {
      // compaction keeps the total weight, so it is always n
      let totalWeight = 0n;
      for (const c of compactors) {
        if (c.numItems === 0) continue; // an empty compactor adds no weight
        totalWeight += BigInt(c.numItems) << BigInt(c.lgWeight);
      }
      if (totalWeight >= 1n << 64n) {
        throw new SketchFormatError('Possible corruption: the total weight of the retained items overflows');
      }
      if (BigInt(n) !== totalWeight) {
        throw new SketchFormatError(
          `Possible corruption: n ${n} is not the total weight of the retained items ${totalWeight}`,
        );
      }
    } else {
      const c0 = compactors[0]!;
      if (c0.numItems === 0)
        throw new SketchFormatError('Possible corruption: non-empty sketch with no items');
      const items = c0.items!;
      n = c0.numItems;
      let minIt = c0.begin();
      let maxIt = minIt;
      for (let i = c0.begin(); i < c0.end(); i++) {
        if (this.comparator(items[i]!, items[minIt]!) < 0) minIt = i;
        if (this.comparator(items[maxIt]!, items[i]!) < 0) maxIt = i;
      }
      minItem = items[minIt]!;
      maxItem = items[maxIt]!;
    }
    this.n = n;
    this.minItem = minItem;
    this.maxItem = maxItem;
    this.compactors = compactors;
    this.updateMaxNomSize();
    this.updateNumRetained();
  }

  // ---------------------------------------------------------------------------------------------
  // internals

  private normalizeSplitPoints(splitPoints: readonly T[]): T[] {
    const r = new Array<T>(splitPoints.length);
    for (let i = 0; i < splitPoints.length; i++) r[i] = this.ops.normalizeQuery(splitPoints[i]!);
    if (this.sortedView === null) checkSplitPoints(r, this.comparator, this.ops.floatingPoint);
    return r;
  }

  private setupSortedView(): QuantilesSortedView<T> {
    if (this.sortedView === null) this.sortedView = this.getSortedView();
    return this.sortedView;
  }

  private grow(): void {
    const lgWeight = this.compactors.length;
    this.compactors.push(
      new ReqCompactor<T>(this.hra, lgWeight, this.k, this.comparator, this.ops, this.random),
    );
    this.updateMaxNomSize();
  }

  private updateMaxNomSize(): void {
    let size = 0;
    for (const c of this.compactors) size += c.getNomCapacity();
    this.maxNomSize = size;
  }

  private updateNumRetained(): void {
    let num = 0;
    for (const c of this.compactors) num += c.numItems;
    this.numRetained = num;
  }

  private compress(): void {
    for (let h = 0; h < this.compactors.length; ++h) {
      const c = this.compactors[h]!;
      if (c.numItems >= c.getNomCapacity()) {
        if (h === 0) c.sort();
        if (h + 1 >= this.compactors.length) this.grow(); // at the top? add a level, increases maxNomSize
        const num = c.compact(this.compactors[h + 1]!);
        this.numRetained -= num;
        this.maxNomSize += c.lastNomCapacityDelta;
      }
    }
  }
}

/** Options of {@link ReqSketch}. */
export interface ReqSketchOptions<T> {
  /**
   * Parameter k (default 12): larger k gives smaller error and a larger sketch. Odd values are rounded
   * down to even and values below 4 become 4, as in the reference; values above 1024 are rejected.
   */
  k?: number;
  /** High rank accuracy mode (default true): accurate for ranks close to 1 instead of close to 0. */
  hra?: boolean;
  /** Total order of the items. */
  comparator: Comparator<T>;
  /** Source of random bits for compaction (default Math.random). */
  random?: RandomSource;
}

/** Options of {@link ReqSketch.deserialize}. */
export interface ReqSketchDeserializeOptions<T> {
  /** Item deserializer, matching the SerDe used to serialize. */
  serde: SerDe<T>;
  /** Total order of the items. */
  comparator: Comparator<T>;
  /** Source of random bits for subsequent compactions (default Math.random). */
  random?: RandomSource;
}

/**
 * REQ sketch of generic items ordered by a comparator, for example strings.
 * Binary compatible with C++ `req_sketch<T>` given a matching SerDe.
 * Use {@link ReqFloatsSketch} or {@link ReqIntsSketch} for numbers.
 * @typeParam T - item type
 */
export class ReqSketch<T> extends ReqSketchBase<T> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [0, 1024]
   */
  constructor(options: ReqSketchOptions<T>) {
    if (options === null || typeof options !== 'object') throw new TypeError('options are required');
    super(
      options.k ?? ReqConstants.DEFAULT_K,
      options.hra ?? true,
      options.comparator,
      options.random ?? defaultRandom,
      genericItemOps as ItemOps<T>,
    );
  }

  /** Size in bytes of the serialized sketch. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    return this.serializedSizeBytes(requireSerDe(serde));
  }

  /** Serializes the sketch using the given item SerDe. */
  serialize(serde: SerDe<T>): Uint8Array {
    return this.serializeWith(requireSerDe(serde));
  }

  /**
   * Deserializes a sketch.
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize<T>(bytes: Uint8Array, options: ReqSketchDeserializeOptions<T>): ReqSketch<T> {
    if (options === null || typeof options !== 'object') throw new TypeError('options are required');
    const serde = requireSerDe(options.serde);
    const sketch = new ReqSketch<T>({ comparator: options.comparator, random: options.random });
    sketch.loadFrom(bytes, serde);
    return sketch;
  }
}
