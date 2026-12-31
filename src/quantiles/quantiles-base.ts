/*
 * Classic Quantiles sketch (low discrepancy mergeable quantiles sketch).
 * Port of C++ `quantiles_sketch` (datasketches-cpp quantiles/include/quantiles_sketch_impl.hpp),
 * with the Java `QuantilesDoublesSketch` / `QuantilesItemsSketch` serialization formats in mind.
 */

import { crPow } from '../common/cr-math';
import { formatDouble } from '../common/format';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { Comparator } from '../common/comparator';
import { popcount32 } from '../common/bits';
import {
  cdfToPmf,
  checkRank,
  checkRanks,
  normalizeSplitPoints,
  QuantilesSortedView,
} from '../common/quantiles-sorted-view';
import { defaultRandom, randomBit, randomInt, type RandomSource } from '../common/random';
import type { ItemCodec } from './codec';
import type { MutableArrayLike } from './std-sort';

/** Constants of the classic Quantiles sketch. */
export const QuantilesConstants = {
  /** Default value of parameter k (about 1.7% normalized rank error). */
  DEFAULT_K: 128,
  /** Minimum value of parameter k. */
  MIN_K: 2,
  /** Maximum value of parameter k. */
  MAX_K: 32768,
} as const;

/** An item retained by a classic Quantiles sketch together with its weight. */
export interface QuantilesSketchEntry<T> {
  /** The retained item. */
  item: T;
  /** Weight of the item: 1 for the base buffer, 2^(level + 1) for a level. */
  weight: number;
}

const EMPTY_MESSAGE = 'operation is undefined for an empty sketch';

const SERIAL_VERSION_1 = 1;
const SERIAL_VERSION_2 = 2;
const SERIAL_VERSION = 3;
const FAMILY = 8;
const FLAG_IS_EMPTY = 1 << 2;
const FLAG_IS_COMPACT = 1 << 3;
const FLAG_IS_SORTED = 1 << 4;
const PREAMBLE_LONGS_SHORT = 1;
const PREAMBLE_LONGS_FULL = 2;
const EMPTY_SIZE_BYTES = 8;
const DATA_START = 16;

const TWO32 = 4294967296;

/* ---- bit pattern helpers: the bit pattern is floor(n / 2k) < 2^53, held in a number ---- */

/** Number of bits needed to represent v (0 for 0). */
function bitLength(v: number): number {
  if (v === 0) return 0;
  if (v < TWO32) return 32 - Math.clz32(v);
  return 64 - Math.clz32(Math.floor(v / TWO32));
}

function popcount53(v: number): number {
  return popcount32((v % TWO32) >>> 0) + popcount32(Math.floor(v / TWO32));
}

function isBitSet(v: number, bit: number): boolean {
  return Math.floor(v / 2 ** bit) % 2 === 1;
}

/** Zero-based position of the lowest zero bit of `bits` at or above `startingBit`. */
function lowestZeroBitStartingAt(bits: number, startingBit: number): number {
  let pos = startingBit & 0x3f;
  let b = Math.floor(bits / 2 ** pos);
  while (b % 2 === 1) {
    b = Math.floor(b / 2);
    pos++;
  }
  return pos;
}

function computeBitPattern(k: number, n: number): number {
  return Math.floor(n / (2 * k));
}

function computeBaseBufferItems(k: number, n: number): number {
  return n % (2 * k);
}

function computeLevelsNeeded(k: number, n: number): number {
  return bitLength(computeBitPattern(k, n));
}

function computeRetainedItems(k: number, n: number): number {
  return computeBaseBufferItems(k, n) + k * popcount53(computeBitPattern(k, n));
}

function isValidK(k: number): boolean {
  return (
    Number.isInteger(k) &&
    k >= QuantilesConstants.MIN_K &&
    k <= QuantilesConstants.MAX_K &&
    (k & (k - 1)) === 0
  );
}

/** Validates parameter k. @internal */
export function checkQuantilesK(k: number): void {
  if (!isValidK(k)) {
    throw new RangeError(
      `k must be a power of 2 that is >= ${QuantilesConstants.MIN_K} and <= ${QuantilesConstants.MAX_K}. Found: ${k}`,
    );
  }
}

/** Parsed serialization header. @internal */
interface ParsedHeader {
  k: number;
  serialVersion: number;
  flags: number;
}

/**
 * Common implementation of the classic Quantiles sketch, shared by {@link QuantilesSketch}
 * (generic items) and the numeric variants ({@link QuantilesDoublesSketch},
 * {@link QuantilesFloatsSketch}, {@link QuantilesIntsSketch}).
 *
 * This is a stochastic streaming sketch that enables near-real time analysis of the approximate
 * distribution of items from a very large stream in a single pass, using the low discrepancy
 * mergeable quantiles algorithm (Agarwal, Cormode, Huang, Phillips, Wei and Yi, "Mergeable
 * Summaries"). The accuracy depends on k: k = 128 gives a normalized rank error of about 1.7%.
 *
 * @typeParam T - item type
 * @typeParam S - storage array type (a JS array or a typed array)
 */
export abstract class QuantilesSketchBase<T, S extends MutableArrayLike<T> = MutableArrayLike<T>> {
  /** @internal */ protected k: number;
  /** @internal */ protected n = 0;
  /** @internal floor(n / 2k): bit i set means level i holds k items */ protected bitPattern = 0;
  /** @internal */ protected baseBuffer: S;
  /** @internal */ protected baseBufferCount = 0;
  /** @internal each allocated level has room for exactly k items */ protected levels: S[] = [];
  /** @internal */ protected minItem: T | undefined = undefined;
  /** @internal */ protected maxItem: T | undefined = undefined;
  /** @internal */ protected isBaseBufferSorted = true;
  /** @internal */ protected sortedView: QuantilesSortedView<T> | null = null;
  /** @internal */ protected readonly random: RandomSource;
  /** @internal */ protected readonly comparator: Comparator<T>;

  /** @internal */
  protected constructor(k: number, comparator: Comparator<T>, random: RandomSource | undefined) {
    checkQuantilesK(k);
    if (typeof comparator !== 'function') throw new TypeError('comparator must be a function');
    if (random !== undefined && (random === null || typeof random.nextDouble !== 'function')) {
      throw new TypeError('random must implement RandomSource');
    }
    this.k = k;
    this.comparator = comparator;
    this.random = random ?? defaultRandom;
    this.baseBuffer = this.newStore(Math.min(4, 2 * k));
  }

  /* ------------------------------------ hooks ------------------------------------------- */

  /** Allocates item storage. @internal */
  protected abstract newStore(capacity: number): S;
  /** Strict ordering of items. @internal */
  protected abstract less(a: T, b: T): boolean;
  /** Sorts `store[from, to)` exactly like the C++ library does. @internal */
  protected abstract sortStore(store: S, from: number, to: number): void;
  /** Creates an empty sketch of the same type with the given k, comparator and random source. @internal */
  protected abstract createEmpty(k: number): this;
  /** True for floating point items (enables NaN checks of split points). @internal */
  protected abstract isFloatingPoint(): boolean;

  /**
   * Converts query items (ranked items, split points) to the item type, e.g. rounding to
   * single precision; null if no conversion is needed. @internal
   */
  protected queryItemConverter(): ((item: T) => T) | null {
    return null;
  }

  /* ------------------------------------ accessors ----------------------------------------- */

  /** Returns parameter k, which controls the size and accuracy of the sketch. */
  getK(): number {
    return this.k;
  }

  /** Returns the length of the input stream (number of items presented to the sketch). */
  getN(): number {
    return this.n;
  }

  /** Returns true if the sketch has not seen any items. */
  isEmpty(): boolean {
    return this.n === 0;
  }

  /** Returns true if the sketch is in estimation mode (it no longer retains every item). */
  isEstimationMode(): boolean {
    return this.bitPattern !== 0;
  }

  /** Returns the number of items retained by the sketch. */
  getNumRetained(): number {
    return computeRetainedItems(this.k, this.n);
  }

  /** Returns the comparator that orders the items of this sketch. */
  getComparator(): Comparator<T> {
    return this.comparator;
  }

  /**
   * Returns the smallest item seen by the sketch (exact).
   * @throws Error if the sketch is empty
   */
  getMinItem(): T {
    if (this.n === 0) throw new Error(EMPTY_MESSAGE);
    return this.minItem!;
  }

  /**
   * Returns the largest item seen by the sketch (exact).
   * @throws Error if the sketch is empty
   */
  getMaxItem(): T {
    if (this.n === 0) throw new Error(EMPTY_MESSAGE);
    return this.maxItem!;
  }

  /**
   * Returns the normalized rank error of this sketch: the "single-sided" error for rank and
   * quantile queries (`pmf = false`) or the "double-sided" error for {@link getPMF} (`pmf = true`).
   * The constants were derived as the best fit to the 99th percentile of the empirically measured
   * maximum error in thousands of trials.
   */
  getNormalizedRankError(pmf: boolean): number {
    return QuantilesSketchBase.getNormalizedRankError(this.k, pmf);
  }

  /**
   * Returns the normalized rank error for a given k (see the instance method).
   * @param k - the configuration parameter
   * @param pmf - true for the error of PMF queries, false for rank, quantile and CDF queries
   */
  static getNormalizedRankError(k: number, pmf: boolean): number {
    return pmf ? 1.854 / crPow(k, 0.9657) : 1.576 / crPow(k, 0.9726);
  }

  /* ------------------------------------ update ------------------------------------------- */

  private checkNIncrease(increase: number): void {
    if (increase > Number.MAX_SAFE_INTEGER - this.n) {
      throw new RangeError('n would exceed 2^53 - 1');
    }
  }

  /** Adds a valid item: updates min/max and inserts it into the base buffer. @internal */
  protected insertItem(item: T): void {
    this.checkNIncrease(1);
    if (this.n === 0) {
      this.minItem = item;
      this.maxItem = item;
    } else {
      if (this.less(item, this.minItem!)) this.minItem = item;
      if (this.less(this.maxItem!, item)) this.maxItem = item;
    }
    this.sortedView = null;
    this.insertBase(item);
  }

  /** Adds an item to the base buffer and counts it (C++ `insert_base`). @internal */
  protected insertBase(item: T): void {
    if (this.baseBufferCount + 1 > this.baseBuffer.length) this.growBaseBuffer();
    const fillsBaseBuffer = this.baseBufferCount + 1 === 2 * this.k;
    if (fillsBaseBuffer) this.growLevelsIfNeeded(this.n + 1);
    this.baseBuffer[this.baseBufferCount++] = item;
    if (fillsBaseBuffer) {
      this.processFullBaseBuffer(this.n + 1);
    } else if (this.baseBufferCount > 1) {
      this.isBaseBufferSorted = false;
    }
    this.n++;
  }

  private growBaseBuffer(): void {
    const oldCap = this.baseBuffer.length;
    const newCap = Math.max(Math.min(2 * this.k, 2 * oldCap), 1);
    const nb = this.newStore(newCap);
    for (let i = 0; i < this.baseBufferCount; i++) nb[i] = this.baseBuffer[i]!;
    this.baseBuffer = nb;
  }

  private processFullBaseBuffer(newN: number): void {
    this.sortStore(this.baseBuffer, 0, 2 * this.k);
    this.inPlacePropagateCarry(0, null, this.baseBuffer, true);
    this.baseBufferCount = 0;
    this.isBaseBufferSorted = true;
    if (computeBitPattern(this.k, newN) !== this.bitPattern) {
      throw new Error(
        `Internal error: n / 2k (${computeBitPattern(this.k, newN)}) != bit_pattern ${this.bitPattern}`,
      );
    }
  }

  /** Adds the levels needed for n items. @internal */
  protected growLevelsIfNeeded(n: number): void {
    const levelsNeeded = computeLevelsNeeded(this.k, n);
    while (this.levels.length < levelsNeeded) this.levels.push(this.newStore(this.k));
  }

  private inPlacePropagateCarry(
    startingLevel: number,
    bufSizeK: ArrayLike<T> | null,
    bufSize2k: S,
    applyAsUpdate: boolean,
  ): void {
    const k = this.k;
    const bitPattern = this.bitPattern;
    const endingLevel = lowestZeroBitStartingAt(bitPattern, startingLevel);
    const out = this.levels[endingLevel]!;
    if (applyAsUpdate) {
      this.zipBuffer(bufSize2k, out);
    } else {
      for (let i = 0; i < k; i++) out[i] = bufSizeK![i]!;
    }
    for (let lvl = startingLevel; lvl < endingLevel; lvl++) {
      if (!isBitSet(bitPattern, lvl)) throw new Error('unexpected empty level in bit_pattern');
      this.mergeTwoSizeKBuffers(this.levels[lvl]!, out, bufSize2k);
      this.zipBuffer(bufSize2k, out);
    }
    this.bitPattern = bitPattern + 2 ** startingLevel;
  }

  /** Keeps every other item of a 2k buffer, starting at a random offset. */
  private zipBuffer(bufIn: ArrayLike<T>, bufOut: S): void {
    const k = this.k;
    const offset = randomBit(this.random);
    for (let i = offset, o = 0; o < k; i += 2, o++) bufOut[o] = bufIn[i]!;
  }

  /** Keeps every `stride`-th item of a buffer of stride * k items, starting at a random offset. */
  private zipBufferWithStride(bufIn: ArrayLike<T>, bufOut: S, stride: number): void {
    const k = this.k;
    const offset = randomInt(this.random, stride);
    for (let i = offset, o = 0; o < k; i += stride, o++) bufOut[o] = bufIn[i]!;
  }

  private mergeTwoSizeKBuffers(src1: ArrayLike<T>, src2: ArrayLike<T>, dst: S): void {
    const k = this.k;
    let i = 0;
    let j = 0;
    let o = 0;
    while (i < k && j < k) {
      if (this.less(src1[i]!, src2[j]!)) dst[o++] = src1[i++]!;
      else dst[o++] = src2[j++]!;
    }
    while (i < k) dst[o++] = src1[i++]!;
    while (j < k) dst[o++] = src2[j++]!;
  }

  /* ------------------------------------ merge -------------------------------------------- */

  /**
   * Merges another sketch of the same type into this one.
   *
   * Sketches with different k can be merged: if the other sketch is in estimation mode and has
   * a smaller k, this sketch is downsampled to the smaller k (its error grows accordingly).
   * @param other - sketch to merge into this one (left unchanged)
   * @throws RangeError if the combined stream length would exceed 2^53 - 1
   */
  merge(other: this): void {
    if (!(other instanceof QuantilesSketchBase) || other.constructor !== this.constructor) {
      throw new TypeError('can only merge a quantiles sketch of the same type');
    }
    if (other.n === 0) return;
    this.checkNIncrease(other.n);
    if (other === this) other = this.copy();
    this.sortedView = null;
    if (!other.isEstimationMode()) {
      // other is exact: stream its items in, regardless of k
      for (let i = 0; i < other.baseBufferCount; i++) this.insertItem(other.baseBuffer[i]!);
      return;
    }
    if (this.isEstimationMode()) {
      if (this.k === other.k) {
        this.standardMergeFrom(other);
      } else if (this.k > other.k) {
        const copy = this.copyOf(other);
        copy.downsamplingMergeFrom(this);
        this.adopt(copy);
      } else {
        this.downsamplingMergeFrom(other);
      }
    } else {
      // this sketch is exact or empty
      const copy = this.copyOf(other);
      if (this.k <= copy.k) {
        if (this.n !== 0) {
          copy.mergeMinMax(this);
          for (let i = 0; i < this.baseBufferCount; i++) copy.insertBase(this.baseBuffer[i]!);
        }
      } else {
        copy.downsamplingMergeFrom(this);
      }
      this.adopt(copy);
    }
  }

  /** Merges src (same k, estimation mode) into this sketch (C++ `standard_merge`). */
  private standardMergeFrom(src: QuantilesSketchBase<T, S>): void {
    if (src.k !== this.k) throw new RangeError('src.get_k() != tgt.get_k()');
    if (src.n === 0) return;
    const k = this.k;
    const newN = src.n + this.n;
    this.growLevelsIfNeeded(newN);
    const scratch = this.newStore(2 * k);
    this.mergeMinMax(src);
    for (let i = 0; i < src.baseBufferCount; i++) this.insertBase(src.baseBuffer[i]!);
    let srcPattern = src.bitPattern;
    for (let srcLvl = 0; srcPattern !== 0; srcLvl++, srcPattern = Math.floor(srcPattern / 2)) {
      if (srcPattern % 2 === 1) {
        this.inPlacePropagateCarry(srcLvl, src.levels[srcLvl]!, scratch, false);
        this.n += 2 * k * 2 ** srcLvl;
      }
    }
    if (this.n !== newN || computeBitPattern(k, this.n) !== this.bitPattern) {
      throw new Error('Failed internal consistency check after standard_merge()');
    }
  }

  /** Merges src (larger k, a power-of-2 multiple) into this sketch (C++ `downsampling_merge`). */
  private downsamplingMergeFrom(src: QuantilesSketchBase<T, S>): void {
    if (src.k % this.k !== 0) throw new RangeError('src.get_k() is not a multiple of tgt.get_k()');
    if (src.n === 0) return;
    const k = this.k;
    const downsampleFactor = src.k / k;
    const lgSampleFactor = 31 - Math.clz32(downsampleFactor);
    const newN = src.n + this.n;
    this.growLevelsIfNeeded(newN);
    const downBuf = this.newStore(k);
    const scratch = this.newStore(2 * k);
    this.mergeMinMax(src);
    for (let i = 0; i < src.baseBufferCount; i++) this.insertBase(src.baseBuffer[i]!);
    let srcPattern = src.bitPattern;
    for (let srcLvl = 0; srcPattern !== 0; srcLvl++, srcPattern = Math.floor(srcPattern / 2)) {
      if (srcPattern % 2 === 1) {
        this.zipBufferWithStride(src.levels[srcLvl]!, downBuf, downsampleFactor);
        this.inPlacePropagateCarry(srcLvl + lgSampleFactor, downBuf, scratch, false);
        this.n += 2 * k * 2 ** (srcLvl + lgSampleFactor);
      }
    }
    if (this.n !== newN || computeBitPattern(k, this.n) !== this.bitPattern) {
      throw new Error('Failed internal consistency check after downsampling_merge()');
    }
  }

  /** Sets min and max of this sketch to cover src. */
  private mergeMinMax(src: QuantilesSketchBase<T, S>): void {
    if (this.minItem === undefined || this.less(src.minItem!, this.minItem)) this.minItem = src.minItem;
    if (this.maxItem === undefined || this.less(this.maxItem, src.maxItem!)) this.maxItem = src.maxItem;
  }

  /** Takes over the state of another sketch (C++ move assignment). */
  private adopt(src: QuantilesSketchBase<T, S>): void {
    this.k = src.k;
    this.n = src.n;
    this.bitPattern = src.bitPattern;
    this.baseBuffer = src.baseBuffer;
    this.baseBufferCount = src.baseBufferCount;
    this.levels = src.levels;
    this.minItem = src.minItem;
    this.maxItem = src.maxItem;
    this.isBaseBufferSorted = src.isBaseBufferSorted;
    this.sortedView = null;
  }

  /** Deep copy of `src` that uses this sketch's comparator and random source. */
  private copyOf(src: QuantilesSketchBase<T, S>): this {
    const c = this.createEmpty(src.k);
    c.n = src.n;
    c.bitPattern = src.bitPattern;
    c.baseBuffer = c.newStore(src.baseBuffer.length);
    for (let i = 0; i < src.baseBufferCount; i++) c.baseBuffer[i] = src.baseBuffer[i]!;
    c.baseBufferCount = src.baseBufferCount;
    c.levels = src.levels.map((level, lvl) => {
      const copy = c.newStore(src.k);
      if (isBitSet(src.bitPattern, lvl)) for (let i = 0; i < src.k; i++) copy[i] = level[i]!;
      return copy;
    });
    c.minItem = src.minItem;
    c.maxItem = src.maxItem;
    c.isBaseBufferSorted = src.isBaseBufferSorted;
    return c;
  }

  /** Returns an independent deep copy of this sketch (C++ copy constructor). */
  copy(): this {
    return this.copyOf(this);
  }

  /* ------------------------------------ queries ------------------------------------------ */

  // The base buffer and all active levels are sorted when building the view.
  private isMinRetained(): boolean {
    if (this.baseBufferCount > 0 && !this.less(this.minItem!, this.baseBuffer[0]!)) {
      return true;
    }
    for (let lvl = 0; lvl < this.levels.length; lvl++) {
      if (isBitSet(this.bitPattern, lvl) && !this.less(this.minItem!, this.levels[lvl]![0]!)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns the retained items and exact minimum and maximum in ascending order with their
   * cumulative weights. Building the view may sort the base buffer. The view is cached until
   * the sketch changes.
   */
  getSortedView(): QuantilesSortedView<T> {
    if (this.sortedView !== null) return this.sortedView;
    if (!this.isBaseBufferSorted) {
      this.sortStore(this.baseBuffer, 0, this.baseBufferCount);
      this.isBaseBufferSorted = true;
    }
    const view = new QuantilesSortedView<T>(
      this.comparator,
      this.isFloatingPoint(),
      this.queryItemConverter(),
    );
    if (this.isEmpty()) {
      this.sortedView = view;
      return view;
    }
    if (!this.isMinRetained()) {
      view.addMin(this.minItem!);
    }
    view.add(this.baseBuffer, 0, this.baseBufferCount, 1);
    let weight = 1;
    for (let lvl = 0; lvl < this.levels.length; lvl++) {
      weight *= 2;
      if (isBitSet(this.bitPattern, lvl)) view.add(this.levels[lvl]!, 0, this.k, weight);
    }
    view.convertToCumulativeWithMax(this.maxItem!);
    this.sortedView = view;
    return view;
  }

  /**
   * Returns an approximation to the normalized rank (in [0, 1]) of the given item.
   * @param item - item to be ranked
   * @param inclusive - if true (default) the weight of the item itself is included in the rank
   * @throws Error if the sketch is empty
   */
  getRank(item: T, inclusive = true): number {
    if (this.n === 0) throw new Error(EMPTY_MESSAGE);
    return this.getSortedView().getRank(item, inclusive);
  }

  /**
   * Approximate normalized ranks in input order. Returns a plain number array even for typed arrays.
   * @throws Error if the sketch is empty
   */
  getRanks(items: ArrayLike<T>, inclusive = true): number[] {
    if (this.n === 0) {
      throw new Error(EMPTY_MESSAGE);
    }
    return QuantilesSortedView.ranksFromView(items, inclusive, this.queryItemConverter(), () =>
      this.getSortedView(),
    );
  }

  /**
   * Returns an approximation to the item at the given normalized rank of the hypothetical
   * sorted stream.
   * @param rank - normalized rank in [0, 1]
   * @param inclusive - if true (default) the returned item is the smallest one whose inclusive
   *   rank is at least `rank`; otherwise the smallest one whose rank is greater than `rank`
   * @throws Error if the sketch is empty
   * @throws RangeError if rank is not in [0, 1]
   */
  getQuantile(rank: number, inclusive = true): T {
    if (this.n === 0) throw new Error(EMPTY_MESSAGE);
    if (this.sortedView === null) checkRank(rank);
    return this.getSortedView().getQuantile(rank, inclusive);
  }

  /**
   * Returns the quantiles at each of the given normalized ranks (see {@link getQuantile}).
   * @throws Error if the sketch is empty
   * @throws RangeError if a rank is not in [0, 1]
   */
  getQuantiles(ranks: ArrayLike<number>, inclusive = true): T[] {
    if (this.n === 0) throw new Error(EMPTY_MESSAGE);
    if (this.sortedView === null) checkRanks(ranks);
    return this.getSortedView().getQuantiles(ranks, inclusive);
  }

  /**
   * Returns an approximation to the Cumulative Distribution Function of the input stream at
   * the given split points: the normalized ranks of the split points followed by 1.
   * @param splitPoints - unique, monotonically increasing items
   * @param inclusive - if true (default) items equal to a split point count to the left of it
   * @throws Error if the sketch is empty
   * @throws RangeError if the split points are not unique and increasing (or contain NaN)
   */
  getCDF(splitPoints: readonly T[], inclusive = true): number[] {
    if (this.n === 0) throw new Error(EMPTY_MESSAGE);
    const points = normalizeSplitPoints(
      splitPoints,
      this.comparator,
      this.isFloatingPoint(),
      this.queryItemConverter(),
    );
    return this.getSortedView().getCDFForNormalizedSplits(points, inclusive);
  }

  /**
   * Returns an approximation to the Probability Mass Function of the input stream: the
   * fraction of items in each of the m + 1 intervals defined by the m split points.
   * @param splitPoints - unique, monotonically increasing items
   * @param inclusive - if true (default) items equal to a split point count to the left of it
   * @throws Error if the sketch is empty
   * @throws RangeError if the split points are not unique and increasing (or contain NaN)
   */
  getPMF(splitPoints: readonly T[], inclusive = true): number[] {
    return cdfToPmf(this.getCDF(splitPoints, inclusive));
  }

  /**
   * Iterates over the retained items with their weights: the base buffer first (weight 1),
   * then each non-empty level (weight 2^(level + 1)).
   */
  *[Symbol.iterator](): IterableIterator<QuantilesSketchEntry<T>> {
    for (let i = 0; i < this.baseBufferCount; i++) yield { item: this.baseBuffer[i]!, weight: 1 };
    let weight = 1;
    for (let lvl = 0; lvl < this.levels.length; lvl++) {
      weight *= 2;
      if (!isBitSet(this.bitPattern, lvl)) continue;
      const level = this.levels[lvl]!;
      for (let i = 0; i < this.k; i++) yield { item: level[i]!, weight };
    }
  }

  /**
   * Returns a human readable summary of the sketch.
   * @param printLevels - include the number of items in each level
   * @param printItems - include the retained items
   */
  toString(printLevels = false, printItems = false): string {
    const lines: string[] = [];
    lines.push('### Quantiles Sketch summary:');
    lines.push(`   K              : ${this.k}`);
    lines.push(`   N              : ${this.n}`);
    lines.push(`   Epsilon        : ${formatDouble(this.getNormalizedRankError(false) * 100, 3)}%`);
    lines.push(`   Epsilon PMF    : ${formatDouble(this.getNormalizedRankError(true) * 100, 3)}%`);
    lines.push(`   Empty          : ${this.isEmpty()}`);
    lines.push(`   Estimation mode: ${this.isEstimationMode()}`);
    lines.push(`   Levels (w/o BB): ${this.levels.length}`);
    lines.push(`   Used Levels    : ${popcount53(this.bitPattern)}`);
    lines.push(`   Retained items : ${this.getNumRetained()}`);
    if (!this.isEmpty()) {
      lines.push(`   Min item      : ${String(this.minItem)}`);
      lines.push(`   Max item      : ${String(this.maxItem)}`);
    }
    lines.push('### End sketch summary');
    if (printLevels) {
      lines.push('### Quantiles Sketch levels:');
      lines.push('   index: items in use');
      lines.push(`   BB: ${this.baseBufferCount}`);
      for (let i = 0; i < this.levels.length; i++) {
        lines.push(`   ${i}: ${isBitSet(this.bitPattern, i) ? this.k : 0}`);
      }
      lines.push('### End sketch levels');
    }
    if (printItems) {
      lines.push('### Quantiles Sketch data:');
      lines.push(' BB:');
      for (let i = 0; i < this.baseBufferCount; i++) lines.push(`    ${String(this.baseBuffer[i])}`);
      for (let lvl = 0; lvl < this.levels.length; lvl++) {
        lines.push(` level ${lvl}:`);
        if (!isBitSet(this.bitPattern, lvl)) continue;
        const level = this.levels[lvl]!;
        for (let i = 0; i < this.k; i++) lines.push(`   ${String(level[i])}`);
      }
      lines.push('### End sketch data');
    }
    return lines.join('\n') + '\n';
  }

  /* ------------------------------------ serialization ------------------------------------ */

  /** Serialized size in bytes when items are encoded with `codec`. @internal */
  protected serializedSizeWith(codec: ItemCodec<T>): number {
    if (this.n === 0) return EMPTY_SIZE_BYTES;
    if (codec.fixedSize > 0) return DATA_START + (this.getNumRetained() + 2) * codec.fixedSize;
    let size = DATA_START + codec.sizeOf(this.minItem!) + codec.sizeOf(this.maxItem!);
    for (let i = 0; i < this.baseBufferCount; i++) size += codec.sizeOf(this.baseBuffer[i]!);
    for (let lvl = 0; lvl < this.levels.length; lvl++) {
      if (!isBitSet(this.bitPattern, lvl)) continue;
      const level = this.levels[lvl]!;
      for (let i = 0; i < this.k; i++) size += codec.sizeOf(level[i]!);
    }
    return size;
  }

  /** Serializes with the given item codec (C++ compact format, serial version 3). @internal */
  protected serializeWith(codec: ItemCodec<T>, headerSizeBytes: number): Uint8Array {
    if (!Number.isInteger(headerSizeBytes) || headerSizeBytes < 0) {
      throw new RangeError(`headerSizeBytes must be a non-negative integer, got ${headerSizeBytes}`);
    }
    const empty = this.n === 0;
    const w = new ByteWriter(headerSizeBytes + (codec.fixedSize > 0 ? this.serializedSizeWith(codec) : 64));
    w.zeros(headerSizeBytes);
    w.u8(empty ? PREAMBLE_LONGS_SHORT : PREAMBLE_LONGS_FULL);
    w.u8(SERIAL_VERSION);
    w.u8(FAMILY);
    // side effect: the base buffer is always sorted since the format is compact and sorted
    this.sortStore(this.baseBuffer, 0, this.baseBufferCount);
    this.isBaseBufferSorted = true;
    w.u8((empty ? FLAG_IS_EMPTY : 0) | FLAG_IS_SORTED | FLAG_IS_COMPACT);
    w.u16(this.k);
    w.u16(0);
    if (!empty) {
      w.u64n(this.n);
      codec.writeOne(w, this.minItem!);
      codec.writeOne(w, this.maxItem!);
      codec.write(w, this.baseBuffer, 0, this.baseBufferCount);
      for (let lvl = 0; lvl < this.levels.length; lvl++) {
        if (isBitSet(this.bitPattern, lvl)) codec.write(w, this.levels[lvl]!, 0, this.k);
      }
    }
    return w.toBytes();
  }

  /** Reads and validates the 8-byte preamble. @internal */
  private static parseHeader(r: ByteReader): ParsedHeader & { empty: boolean } {
    if (r.remaining < 8) {
      throw new SketchFormatError(`at least 8 bytes expected, actual ${r.remaining}`);
    }
    const preambleLongs = r.u8();
    const serialVersion = r.u8();
    const familyId = r.u8();
    const flags = r.u8();
    const k = r.u16();
    r.u16(); // unused
    if (!isValidK(k)) {
      throw new SketchFormatError(
        `k must be a power of 2 that is >= ${QuantilesConstants.MIN_K} and <= ${QuantilesConstants.MAX_K}. Found: ${k}`,
      );
    }
    if (
      serialVersion !== SERIAL_VERSION &&
      serialVersion !== SERIAL_VERSION_1 &&
      serialVersion !== SERIAL_VERSION_2
    ) {
      throw new SketchFormatError(
        `Possible corruption. Unrecognized serialization version: ${serialVersion}`,
      );
    }
    if (familyId !== FAMILY) {
      throw new SketchFormatError(
        `Possible corruption. Family id does not indicate quantiles sketch: ${familyId}`,
      );
    }
    const empty = (flags & FLAG_IS_EMPTY) !== 0;
    const compact = (flags & FLAG_IS_COMPACT) !== 0;
    // exhaustive list of valid combinations (C++ check_header_validity, computed in uint8_t)
    const sw =
      ((compact ? 1 : 0) + 2 * (empty ? 1 : 0) + 4 * (serialVersion & 0xf) + 32 * (preambleLongs & 0x3f)) &
      0xff;
    switch (sw) {
      case 38: // !compact,  empty, serVer = 1, preLongs = 1
      case 164: // !compact, !empty, serVer = 1, preLongs = 5
      case 42: // !compact,  empty, serVer = 2, preLongs = 1
      case 72: // !compact, !empty, serVer = 2, preLongs = 2
      case 47: //  compact,  empty, serVer = 3, preLongs = 1
      case 46: // !compact,  empty, serVer = 3, preLongs = 1
      case 79: //  compact,  empty, serVer = 3, preLongs = 2
      case 78: // !compact,  empty, serVer = 3, preLongs = 2
      case 77: //  compact, !empty, serVer = 3, preLongs = 2
      case 76: // !compact, !empty, serVer = 3, preLongs = 2
        break;
      default:
        throw new SketchFormatError(
          `Possible sketch corruption. Inconsistent state: preamble_longs = ${preambleLongs}, empty = ${empty}, ` +
            `serialization_version = ${serialVersion}, compact = ${compact}`,
        );
    }
    return { k, serialVersion, flags, empty };
  }

  /**
   * Deserializes a sketch image into a sketch created by `factory(k)`.
   * Reads every serial version and layout the C++ library reads: serial version 1 (Java 0.3),
   * 2 (always compact) and 3, compact or not (Java updatable images store all levels).
   * @internal
   */
  protected static deserializeWith<T, S extends MutableArrayLike<T>, Q extends QuantilesSketchBase<T, S>>(
    bytes: Uint8Array,
    codec: ItemCodec<T>,
    factory: (k: number) => Q,
  ): Q {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
    const r = new ByteReader(bytes);
    const header = QuantilesSketchBase.parseHeader(r);
    const k = header.k;
    if (header.empty) return factory(k);
    const n = r.u64n('n');
    const isCompact = header.serialVersion === SERIAL_VERSION_2 || (header.flags & FLAG_IS_COMPACT) !== 0;
    const isSorted = (header.flags & FLAG_IS_SORTED) !== 0;
    const minItem = codec.readOne(r);
    const maxItem = codec.readOne(r);
    if (header.serialVersion === SERIAL_VERSION_1) r.skip(8); // no longer used
    if (n === 0) return factory(k);

    const sk = factory(k);
    const levelsNeeded = computeLevelsNeeded(k, n);
    const bitPattern = computeBitPattern(k, n);
    const bbItems = computeBaseBufferItems(k, n);
    if (codec.fixedSize > 0) {
      // fail fast on truncated input before allocating
      const levelItems = isCompact ? k * popcount53(bitPattern) : k * levelsNeeded;
      const bbSlots = levelsNeeded === 0 || isCompact ? bbItems : 2 * k;
      r.need((bbSlots + levelItems) * codec.fixedSize, 'sketch data');
    }
    const baseBuffer = sk.newStore(Math.max(Math.min(2 * k, bbItems), Math.min(4, 2 * k)));
    codec.read(r, baseBuffer, 0, bbItems);
    if (!isCompact && levelsNeeded > 0) codec.read(r, null, 0, 2 * k - bbItems); // unused slots
    const levels: S[] = [];
    for (let lvl = 0; lvl < levelsNeeded; lvl++) {
      const level = sk.newStore(k);
      if (isBitSet(bitPattern, lvl)) {
        codec.read(r, level, 0, k);
      } else if (!isCompact) {
        codec.read(r, null, 0, k); // the updatable layout stores empty levels too
      }
      levels.push(level);
    }
    sk.n = n;
    sk.bitPattern = bitPattern;
    sk.baseBuffer = baseBuffer;
    sk.baseBufferCount = bbItems;
    sk.levels = levels;
    sk.minItem = minItem;
    sk.maxItem = maxItem;
    sk.isBaseBufferSorted = isSorted;
    return sk;
  }

  /**
   * Fills an empty sketch from the items of a sketch of another type (C++ type converting
   * constructor): every retained item is converted and keeps its weight.
   * @internal
   */
  protected static convertInto<F, T, S extends MutableArrayLike<T>, Q extends QuantilesSketchBase<T, S>>(
    target: Q,
    other: QuantilesSketchBase<F, MutableArrayLike<F>>,
    convert: (item: F) => T,
  ): Q {
    if (!(other instanceof QuantilesSketchBase)) throw new TypeError('other must be a quantiles sketch');
    if (typeof convert !== 'function') throw new TypeError('convert must be a function');
    const k = other.k;
    if (target.k !== k) throw new Error('target must have the same k as the source sketch');
    const n = other.n;
    target.isBaseBufferSorted = false;
    if (n === 0) return target;
    target.n = n;
    target.bitPattern = computeBitPattern(k, n);
    target.minItem = convert(other.minItem!);
    target.maxItem = convert(other.maxItem!);
    const numLevels = computeLevelsNeeded(k, n);
    target.levels = [];
    for (let i = 0; i < numLevels; i++) target.levels.push(target.newStore(k));
    target.baseBuffer = target.newStore(other.baseBuffer.length);
    target.baseBufferCount = 0;
    for (let i = 0; i < other.baseBufferCount; i++) {
      target.baseBuffer[target.baseBufferCount++] = convert(other.baseBuffer[i]!);
    }
    for (let lvl = 0; lvl < other.levels.length; lvl++) {
      if (!isBitSet(other.bitPattern, lvl)) continue;
      const src = other.levels[lvl]!;
      const dst = target.levels[lvl]!;
      for (let i = 0; i < k; i++) dst[i] = convert(src[i]!);
      for (let i = 1; i < k; i++) {
        if (target.less(dst[i]!, dst[i - 1]!)) {
          throw new Error('Copy construction across types produces invalid sorting');
        }
      }
    }
    return target;
  }
}
