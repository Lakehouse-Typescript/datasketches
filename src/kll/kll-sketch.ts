/*
 * KLL quantiles sketch (Karnin, Lang, Liberty), generic over the item type.
 * Ported from datasketches-cpp kll/include/kll_sketch.hpp and kll_sketch_impl.hpp
 * (cross-checked with datasketches-java kll/KllSketch.java, KllHelper.java, KllItemsSketch.java).
 * The binary format is compatible with C++ kll_sketch<T> and Java KllFloatsSketch /
 * KllDoublesSketch / KllLongsSketch / KllItemsSketch (compact form).
 */

import {
  arrayValidity,
  columnSlice,
  NATIVE_LE,
  type ArrowNumericVector,
  type NumericBatchOptions,
} from '../common/column-batch';
import { crPow } from '../common/cr-math';
import { formatDouble } from '../common/format';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { Comparator } from '../common/comparator';
import {
  checkRank,
  checkRanks,
  checkSplitPoints,
  mapRanks,
  QuantilesSortedView,
  type KolmogorovSmirnovSketch,
} from '../common/quantiles-sorted-view';
import { defaultRandom, type RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import {
  computeTotalCapacity,
  generalCompress,
  isOdd,
  KLL_DEFAULT_K,
  KLL_DEFAULT_M,
  KLL_MAX_K,
  KLL_MIN_K,
  levelCapacity,
  mergeSortedArrays,
  mergeSortedArraysIntoGap,
  randomlyHalveDown,
  randomlyHalveUp,
  sumTheSampleWeights,
  ubOnNumLevels,
} from './kll-helper';
import { genericItemOps, requireSerDe, type ItemBuffer, type ItemOps } from './item-ops';

/** Constants of the KLL sketch family. */
export const KllConstants = {
  /** Default value of parameter K (200). */
  DEFAULT_K: KLL_DEFAULT_K,
  /** Minimum value of parameter K (8). */
  MIN_K: KLL_MIN_K,
  /** Maximum value of parameter K (65535). */
  MAX_K: KLL_MAX_K,
  /** Minimum buffer width (parameter M), always 8. */
  DEFAULT_M: KLL_DEFAULT_M,
  /**
   * Maximum stream length (and weight of a single update) supported by this port: the largest safe
   * integer, 2^53 - 1. The reference allows up to 2^63 - 1, which JavaScript numbers cannot represent.
   */
  MAX_N: Number.MAX_SAFE_INTEGER,
} as const;

/** One retained item of a KLL sketch with its weight, as produced by iteration. */
export interface KllSketchEntry<T> {
  /** The retained item. */
  item: T;
  /** Weight of the item: the number of stream items it represents (a power of 2). */
  weight: number;
}

const EMPTY_SIZE_BYTES = 8;
const DATA_START_SINGLE_ITEM = 8;
const DATA_START = 20;
const SERIAL_VERSION_1 = 1;
const SERIAL_VERSION_2 = 2;
const FAMILY = 15;
const FLAG_IS_EMPTY = 1;
const FLAG_IS_LEVEL_ZERO_SORTED = 2;
const FLAG_IS_SINGLE_ITEM = 4;
const PREAMBLE_INTS_SHORT = 2; // for empty and single item
const PREAMBLE_INTS_FULL = 5;
// growth factor of the items buffer until it holds k items (C++ resize_factor::X8)
const GROWTH_FACTOR = 8;
// the reference computes level capacities up to depth 60
const MAX_NUM_LEVELS = 61;
const EMPTY_MESSAGE = 'operation is undefined for an empty sketch';

function checkK(k: number): void {
  if (!Number.isInteger(k) || k < KLL_MIN_K || k > KLL_MAX_K) {
    throw new RangeError(`K must be >= ${KLL_MIN_K} and <= ${KLL_MAX_K}: ${k}`);
  }
}

function formatPercent(x: number): string {
  return formatDouble(x * 100, 3);
}

/**
 * Common implementation of all KLL sketch variants ({@link KllSketch}, {@link KllDoublesSketch},
 * {@link KllFloatsSketch}, {@link KllIntsSketch}).
 *
 * The KLL sketch is a very compact quantiles sketch with lazy compaction. It answers rank, quantile,
 * PMF and CDF queries with a normalized rank error of about 1.33% (1.65% for PMF) for the default k = 200
 * (see {@link getNormalizedRankError}). The minimum and maximum items are tracked exactly.
 *
 * Ranks are normalized to [0, 1]. With `inclusive = true` (the default) the rank of an item is the
 * fraction of the stream that is less than or equal to it; with `inclusive = false` the fraction that is
 * strictly less.
 *
 * @typeParam T - item type
 */
export abstract class KllSketchBase<T> implements Iterable<KllSketchEntry<T>>, KolmogorovSmirnovSketch<T> {
  /** @internal */
  protected readonly comparator: Comparator<T>;
  /** @internal */
  protected readonly random: RandomSource;
  /** @internal */
  protected readonly ops: ItemOps<T>;
  /** @internal */
  protected k: number;
  /** @internal */
  protected m: number;
  /** @internal for error estimation after merging with different k */
  protected minK: number;
  /** @internal */
  protected numLevels: number;
  /** @internal */
  protected isLevelZeroSorted: boolean;
  /** @internal */
  protected n: number;
  /** @internal level boundaries within `items`; entries [0, numLevels] are meaningful */
  protected levels: Uint32Array;
  /** @internal null until the sketch first receives items */
  protected items: ItemBuffer<T> | null;
  /** @internal */
  protected itemsSize: number;
  /** @internal */
  protected minItem: T | undefined;
  /** @internal */
  protected maxItem: T | undefined;
  private sortedView: QuantilesSortedView<T> | null = null;

  /** @internal */
  protected constructor(k: number, comparator: Comparator<T>, random: RandomSource, ops: ItemOps<T>) {
    checkK(k);
    if (typeof comparator !== 'function') throw new TypeError('comparator must be a function');
    this.comparator = comparator;
    this.random = random;
    this.ops = ops;
    this.k = k;
    this.m = KLL_DEFAULT_M;
    this.minK = k;
    this.numLevels = 1;
    this.isLevelZeroSorted = false;
    this.n = 0;
    this.itemsSize = Math.min(k, KLL_DEFAULT_K);
    this.levels = new Uint32Array(4);
    this.levels[0] = this.levels[1] = this.itemsSize;
    this.items = null;
    this.minItem = undefined;
    this.maxItem = undefined;
  }

  /**
   * Creates an empty sketch of the same variant with the given k.
   * @internal
   */
  protected abstract createEmpty(k: number): KllSketchBase<T>;

  /**
   * Updates the sketch with an item, optionally with a weight (the item is counted `weight` times).
   * NaN items are ignored.
   * @param item - the item
   * @param weight - a positive integer weight (default 1)
   * @throws RangeError if the weight is not a positive safe integer or the stream length would
   *   exceed 2^53 - 1
   */
  update(item: T, weight = 1): void {
    const v = this.ops.normalizeUpdate(item);
    if (v !== v) return; // NaN
    if (weight === 1) {
      this.checkNIncrease(1);
      this.allocateItems();
      this.resetSortedView();
      this.updateMinMax(v);
      this.insertLevelZero(v);
      return;
    }
    if (!Number.isSafeInteger(weight) || weight < 1) {
      throw new RangeError(`weight must be a positive safe integer: ${weight}`);
    }
    this.checkNIncrease(weight);
    this.allocateItems();
    this.resetSortedView();
    if (weight < this.levels[0]!) {
      // fits into level zero without compaction
      this.updateMinMax(v);
      for (let i = 0; i < weight; i++) this.insertLevelZero(v);
    } else {
      this.merge(this.createWeighted(v, weight));
    }
  }

  /** @internal */
  protected updateNumbers(
    this: KllSketchBase<number>,
    values: Int32Array | Float32Array | Float64Array | ArrowNumericVector,
    type: 'int32' | 'float32' | 'float64',
    options: NumericBatchOptions | undefined,
  ): void {
    const ArrayType = type === 'int32' ? Int32Array : type === 'float32' ? Float32Array : Float64Array;
    const width = ArrayType.BYTES_PER_ELEMENT;
    let validity: Uint8Array | undefined;
    let bitOffset: number;
    let items: Int32Array | Float32Array | Float64Array | undefined;
    let data: DataView | undefined;
    if (ArrayBuffer.isView(values)) {
      if (!(values instanceof ArrayType))
        throw new TypeError(`expected a ${ArrayType.name} or ${type} Arrow vector`);
      ({ validity, bitOffset } = arrayValidity(values.length, options, 'updateBatch'));
      items = values;
    } else {
      if (!values || values.type !== type)
        throw new TypeError(`expected a ${ArrayType.name} or ${type} Arrow vector`);
      ({ data, validity, bitOffset } = columnSlice(values, width, options));
      if (NATIVE_LE && data.byteOffset % width === 0) {
        const { buffer, byteOffset } = data;
        if (type === 'int32') items = new Int32Array(buffer, byteOffset, values.length);
        else if (type === 'float32') items = new Float32Array(buffer, byteOffset, values.length);
        else items = new Float64Array(buffer, byteOffset, values.length);
      }
    }
    const length = values.length;
    const value = (i: number): number => {
      const bit = bitOffset + i;
      if (validity !== undefined && !(validity[Math.floor(bit / 8)]! & (1 << (bit & 7)))) return NaN;
      if (items) return items[i]!;
      if (type === 'int32') return data!.getInt32(i * 4, true);
      return type === 'float32' ? data!.getFloat32(i * 4, true) : data!.getFloat64(i * 8, true);
    };
    // Close to the stream limit, count accepted values before modifying the sketch.
    if (length > Number.MAX_SAFE_INTEGER - this.n) {
      let count = 0;
      for (let i = 0; i < length; i++) if (!Number.isNaN(value(i))) count++;
      this.checkNIncrease(count);
    }
    for (let i = 0; i < length; i++) {
      const item = value(i);
      if (item !== item) continue;
      this.resetSortedView();
      this.updateMinMax(item);
      this.insertLevelZero(item);
    }
  }

  /**
   * Merges another sketch of the same variant into this one. The sketches may have different k;
   * the result has the k of this sketch and the error of the smaller k.
   * @throws RangeError if `other` is this sketch
   * @throws Error if the sketches are of incompatible variants
   */
  merge(other: KllSketchBase<T>): void {
    if (this === other) throw new RangeError('A sketch cannot merge with itself.');
    if (!(other instanceof KllSketchBase)) throw new TypeError('other must be a KLL sketch');
    if (other.ops !== this.ops) throw new Error('incompatible KLL sketch variants cannot be merged');
    if (other.isEmpty()) return;
    if (this.m !== other.m) throw new Error(`incompatible M: ${this.m} and ${other.m}`);
    this.checkNIncrease(other.n);
    this.allocateItems(); // the higher levels are merged into items even if other's level zero is empty
    this.resetSortedView();
    const cmp = this.comparator;
    if (this.isEmpty()) {
      this.minItem = other.minItem;
      this.maxItem = other.maxItem;
    } else {
      if (cmp(other.minItem!, this.minItem!) < 0) this.minItem = other.minItem;
      if (cmp(this.maxItem!, other.maxItem!) < 0) this.maxItem = other.maxItem;
    }
    const finalN = this.n + other.n;
    const otherItems = other.items;
    for (let i = other.levels[0]!; i < other.levels[1]!; i++) this.insertLevelZero(otherItems![i]!);
    if (other.numLevels >= 2) this.mergeHigherLevels(other, finalN);
    this.n = finalN;
    if (other.isEstimationMode()) this.minK = Math.min(this.minK, other.minK);
    this.assertCorrectTotalWeight();
  }

  /**
   * Allocates the full item storage (k items) up front, so that it does not grow during the first
   * updates. Optional: storage is otherwise allocated on first use and grows as needed.
   */
  reserve(): void {
    if (this.items === null) {
      this.items = this.ops.alloc(this.k);
      this.itemsSize = this.k;
      this.levels[0] = this.levels[1] = this.k;
    } else if (this.numLevels === 1 && this.itemsSize < this.k) {
      this.growItems(this.k);
      this.resetSortedView();
    }
  }

  /** True if the sketch has not seen any items. */
  isEmpty(): boolean {
    return this.n === 0;
  }

  /** Parameter k, which controls the accuracy and size of the sketch. */
  getK(): number {
    return this.k;
  }

  /** Length of the input stream (total weight of the items seen). */
  getN(): number {
    return this.n;
  }

  /** Number of items retained by the sketch. */
  getNumRetained(): number {
    return this.levels[this.numLevels]! - this.levels[0]!;
  }

  /** True if the sketch has compacted items, so that queries are approximate. */
  isEstimationMode(): boolean {
    return this.numLevels > 1;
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

  /** The comparator that orders the items. */
  getComparator(): Comparator<T> {
    return this.comparator;
  }

  /**
   * Approximate normalized rank of the given item.
   * @param item - the item
   * @param inclusive - if true, the weight of the item itself is included
   * @throws Error if the sketch is empty
   */
  getRank(item: T, inclusive = true): number {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    return this.setupSortedView().getRank(this.ops.normalizeQuery(item), inclusive);
  }

  /**
   * Approximate normalized ranks in input order. Returns a plain number array even for typed arrays.
   * @throws Error if the sketch is empty
   */
  getRanks(items: ArrayLike<T>, inclusive = true): number[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    return mapRanks(items, (item) => {
      const value = this.ops.normalizeQuery(item);
      return this.setupSortedView().getRank(value, inclusive);
    });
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
   * @param splitPoints - unique, monotonically increasing items
   * @param inclusive - if true, ranks include the weight of the split point itself
   * @throws Error if the sketch is empty
   * @throws RangeError if the split points are not unique and increasing (or contain NaN)
   */
  getCDF(splitPoints: readonly T[], inclusive = true): number[] {
    if (this.isEmpty()) throw new Error(EMPTY_MESSAGE);
    const points = this.normalizeSplitPoints(splitPoints);
    return this.setupSortedView().getCDF(points, inclusive);
  }

  /**
   * Normalized rank error of this sketch, derived from its (minimum) k.
   * @param pmf - if true, the "double-sided" error for {@link getPMF}; otherwise the "single-sided"
   *   error for all other queries
   */
  getNormalizedRankError(pmf: boolean): number {
    return KllSketchBase.getNormalizedRankError(this.minK, pmf);
  }

  /**
   * Normalized rank error for the given k. Constants were derived as the best fit to the 99th
   * percentile of the empirically measured maximum error in thousands of trials.
   * @param k - parameter k
   * @param pmf - if true, the "double-sided" error for PMF queries
   */
  static getNormalizedRankError(k: number, pmf: boolean): number {
    return pmf ? 2.446 / crPow(k, 0.9433) : 2.296 / crPow(k, 0.9723);
  }

  /**
   * Sorted view of the retained items with their cumulative weights. The exact minimum and maximum
   * items are always part of the view, so that ranks 0 and 1 map to them.
   * Has the side effect of sorting level zero of the sketch.
   */
  getSortedView(): QuantilesSortedView<T> {
    this.sortLevelZero();
    const view = new QuantilesSortedView<T>(this.comparator, this.ops.floatingPoint);
    if (this.isEmpty()) return view;
    if (!this.isMinRetained()) view.addMin(this.minItem!);
    const items = this.items!;
    let weight = 1;
    for (let level = 0; level < this.numLevels; level++) {
      view.add(items, this.levels[level]!, this.levels[level + 1]!, weight);
      weight *= 2;
    }
    view.convertToCumulativeWithMax(this.maxItem!);
    return view;
  }

  /** Iterates over the retained items with their weights, level by level. */
  *[Symbol.iterator](): IterableIterator<KllSketchEntry<T>> {
    const items = this.items;
    if (items === null) return;
    let weight = 1;
    for (let level = 0; level < this.numLevels; level++) {
      const to = this.levels[level + 1]!;
      for (let i = this.levels[level]!; i < to; i++) yield { item: items[i]!, weight };
      weight *= 2;
    }
  }

  /**
   * Human-readable summary of the sketch.
   * @param printLevels - include the capacity and size of each level
   * @param printItems - include the retained items
   */
  toString(printLevels = false, printItems = false): string {
    const lines: string[] = [];
    lines.push('### KLL sketch summary:');
    lines.push(`   K              : ${this.k}`);
    lines.push(`   min K          : ${this.minK}`);
    lines.push(`   M              : ${this.m}`);
    lines.push(`   N              : ${this.n}`);
    lines.push(`   Epsilon        : ${formatPercent(this.getNormalizedRankError(false))}%`);
    lines.push(`   Epsilon PMF    : ${formatPercent(this.getNormalizedRankError(true))}%`);
    lines.push(`   Empty          : ${this.isEmpty()}`);
    lines.push(`   Estimation mode: ${this.isEstimationMode()}`);
    lines.push(`   Levels         : ${this.numLevels}`);
    lines.push(`   Sorted         : ${this.isLevelZeroSorted}`);
    // a buffer still growing to k items shows the capacity of a full one
    lines.push(`   Capacity items : ${Math.max(this.itemsSize, this.k)}`);
    lines.push(`   Retained items : ${this.getNumRetained()}`);
    if (!this.isEmpty()) {
      lines.push(`   Min item      : ${String(this.minItem)}`);
      lines.push(`   Max item      : ${String(this.maxItem)}`);
    }
    lines.push('### End sketch summary');
    if (printLevels) {
      lines.push('### KLL sketch levels:');
      lines.push('   index: nominal capacity, actual size');
      for (let i = 0; i < this.numLevels; i++) {
        lines.push(`   ${i}: ${levelCapacity(this.k, this.numLevels, i, this.m)}, ${this.safeLevelSize(i)}`);
      }
      lines.push('### End sketch levels');
    }
    if (printItems) {
      lines.push('### KLL sketch data:');
      for (let level = 0; level < this.numLevels; level++) {
        const from = this.levels[level]!;
        const to = this.levels[level + 1]!;
        if (from < to) lines.push(` level ${level}:`);
        for (let i = from; i < to; i++) lines.push(`   ${String(this.items![i])}`);
      }
      lines.push('### End sketch data');
    }
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------------------------------------
  // serialization

  /** @internal */
  protected serializedSizeBytes(serde: SerDe<T> | undefined): number {
    if (this.isEmpty()) return EMPTY_SIZE_BYTES;
    const ops = this.ops;
    if (this.n === 1) return DATA_START_SINGLE_ITEM + ops.sizeOf(this.items![this.levels[0]!]!, serde);
    // the last integer in the levels array is not serialized because it can be derived
    let size = DATA_START + this.numLevels * 4;
    if (ops.fixedItemSize > 0) return size + (this.getNumRetained() + 2) * ops.fixedItemSize;
    size += ops.sizeOf(this.minItem!, serde) + ops.sizeOf(this.maxItem!, serde);
    const items = this.items!;
    const end = this.levels[this.numLevels]!;
    for (let i = this.levels[0]!; i < end; i++) size += ops.sizeOf(items[i]!, serde);
    return size;
  }

  /** @internal */
  protected serializeWith(serde: SerDe<T> | undefined): Uint8Array {
    const ops = this.ops;
    const isEmpty = this.isEmpty();
    const isSingleItem = this.n === 1;
    const out = new ByteWriter(ops.fixedItemSize > 0 ? this.serializedSizeBytes(serde) : 64);
    out.u8(isEmpty || isSingleItem ? PREAMBLE_INTS_SHORT : PREAMBLE_INTS_FULL);
    out.u8(isSingleItem ? SERIAL_VERSION_2 : SERIAL_VERSION_1);
    out.u8(FAMILY);
    out.u8(
      (isEmpty ? FLAG_IS_EMPTY : 0) |
        (this.isLevelZeroSorted ? FLAG_IS_LEVEL_ZERO_SORTED : 0) |
        (isSingleItem ? FLAG_IS_SINGLE_ITEM : 0),
    );
    out.u16(this.k);
    out.u8(this.m);
    out.u8(0); // unused
    if (isEmpty) return out.toBytes();
    if (!isSingleItem) {
      out.u64n(this.n);
      out.u16(this.minK);
      out.u8(this.numLevels);
      out.u8(0); // unused
      if (this.numLevels === 1 && this.itemsSize < this.k) {
        // a buffer still growing to k items is written as a full one
        out.u32(this.levels[0]! + (this.k - this.itemsSize));
      } else {
        for (let i = 0; i < this.numLevels; i++) out.u32(this.levels[i]!);
      }
      const minMax = [this.minItem!, this.maxItem!];
      ops.write(out, minMax, 0, 2, serde);
    }
    ops.write(out, this.items!, this.levels[0]!, this.levels[this.numLevels]!, serde);
    return out.toBytes();
  }

  /**
   * Replaces the state of this (freshly constructed) sketch with the deserialized image.
   * @internal
   */
  protected loadFrom(bytes: Uint8Array, serde: SerDe<T> | undefined): void {
    if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
    const input = new ByteReader(bytes);
    input.need(8, 'KLL preamble');
    const preambleInts = input.u8();
    const serialVersion = input.u8();
    const familyId = input.u8();
    const flags = input.u8();
    const k = input.u16();
    const m = input.u8();
    input.skip(1); // unused

    if (k < KLL_MIN_K) throw new SketchFormatError(`Possible corruption: K must be >= ${KLL_MIN_K}: ${k}`);
    if (m !== KLL_DEFAULT_M)
      throw new SketchFormatError(`Possible corruption: M must be ${KLL_DEFAULT_M}: ${m}`);
    const isEmpty = (flags & FLAG_IS_EMPTY) !== 0;
    const isSingleItem = (flags & FLAG_IS_SINGLE_ITEM) !== 0;
    if (isEmpty || isSingleItem) {
      if (preambleInts !== PREAMBLE_INTS_SHORT) {
        throw new SketchFormatError(
          `Possible corruption: preamble ints must be ${PREAMBLE_INTS_SHORT} for an empty or single item sketch: ${preambleInts}`,
        );
      }
    } else if (preambleInts !== PREAMBLE_INTS_FULL) {
      throw new SketchFormatError(
        `Possible corruption: preamble ints must be ${PREAMBLE_INTS_FULL} for a sketch with more than one item: ${preambleInts}`,
      );
    }
    if (serialVersion !== SERIAL_VERSION_1 && serialVersion !== SERIAL_VERSION_2) {
      throw new SketchFormatError(
        `Possible corruption: serial version mismatch: expected ${SERIAL_VERSION_1} or ${SERIAL_VERSION_2}, got ${serialVersion}`,
      );
    }
    if (familyId !== FAMILY) {
      throw new SketchFormatError(
        `Possible corruption: family mismatch: expected ${FAMILY}, got ${familyId}`,
      );
    }
    input.need(preambleInts * 4 - 8, 'KLL preamble');

    this.resetSortedView();
    this.k = k;
    this.m = KLL_DEFAULT_M;
    this.minK = k;
    this.numLevels = 1;
    this.isLevelZeroSorted = false;
    this.n = 0;
    this.itemsSize = Math.min(k, KLL_DEFAULT_K);
    this.levels = new Uint32Array(4);
    this.levels[0] = this.levels[1] = this.itemsSize;
    this.items = null;
    this.minItem = undefined;
    this.maxItem = undefined;
    if (isEmpty) return;

    let n: number;
    let minK: number;
    let numLevels: number;
    if (isSingleItem) {
      n = 1;
      minK = k;
      numLevels = 1;
    } else {
      const n64 = input.u64();
      minK = input.u16();
      numLevels = input.u8();
      input.skip(1); // unused
      if (numLevels === 0) throw new SketchFormatError('Possible corruption: number of levels must be > 0');
      if (numLevels > MAX_NUM_LEVELS) {
        throw new SketchFormatError(
          `Possible corruption: number of levels must be <= ${MAX_NUM_LEVELS}: ${numLevels}`,
        );
      }
      if (n64 === 0n || n64 > 0x7fffffffffffffffn) {
        throw new SketchFormatError(`Possible corruption: n must be from 1 to 2^63 - 1: ${n64}`);
      }
      if (n64 > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new SketchFormatError(`n exceeds the supported maximum of 2^53 - 1: ${n64}`);
      }
      n = Number(n64);
    }
    const levels = new Uint32Array(numLevels + 2);
    const capacity = computeTotalCapacity(k, KLL_DEFAULT_M, numLevels);
    if (isSingleItem) {
      levels[0] = capacity - 1;
    } else {
      // the last integer in levels is not serialized because it can be derived
      input.need(numLevels * 4, 'KLL levels');
      for (let i = 0; i < numLevels; i++) levels[i] = input.u32();
    }
    levels[numLevels] = capacity;
    for (let i = 1; i <= numLevels; i++) {
      if (levels[i - 1]! > levels[i]!) {
        throw new SketchFormatError(
          `Possible corruption: levels[${i - 1}] = ${levels[i - 1]} > levels[${i}] = ${levels[i]}`,
        );
      }
    }
    const numRetained = capacity - levels[0]!;
    if (numRetained === 0) {
      throw new SketchFormatError('Possible corruption: a sketch that is not empty retains no items');
    }
    if (n < numRetained) {
      throw new SketchFormatError(
        `Possible corruption: n ${n} is less than the number of retained items ${numRetained}`,
      );
    }
    // Stricter than the reference, which accepts such images and then fails in merge() (logic_error):
    // compaction preserves the total weight, so n is always the total weight of the retained items,
    // and the levels above the highest one with weight <= n are empty.
    let totalWeight = 0n;
    for (let level = 0; level < numLevels; level++) {
      totalWeight += BigInt(levels[level + 1]! - levels[level]!) << BigInt(level);
    }
    if (totalWeight !== BigInt(n)) {
      throw new SketchFormatError(
        `Possible corruption: n ${n} is not the total weight of the retained items ${totalWeight}`,
      );
    }
    if (numLevels > ubOnNumLevels(n)) {
      throw new SketchFormatError(`Possible corruption: ${numLevels} levels is too many for n ${n}`);
    }
    const ops = this.ops;
    let minItem: T | undefined;
    let maxItem: T | undefined;
    if (!isSingleItem) {
      const minMax = ops.alloc(2);
      ops.read(input, 2, minMax, 0, serde);
      minItem = minMax[0]!;
      maxItem = minMax[1]!;
    }
    if (ops.fixedItemSize > 0) input.need(numRetained * ops.fixedItemSize, 'KLL items');
    const items = ops.alloc(capacity);
    ops.read(input, numRetained, items, levels[0]!, serde);
    if (input.remaining !== 0) {
      throw new SketchFormatError(`deserialized size mismatch: ${input.remaining} trailing bytes`);
    }
    if (isSingleItem) {
      minItem = items[levels[0]!]!;
      maxItem = minItem;
    }
    this.minK = minK;
    this.n = n;
    this.numLevels = numLevels;
    this.levels = levels;
    this.items = items;
    this.itemsSize = capacity;
    this.minItem = minItem;
    this.maxItem = maxItem;
    this.isLevelZeroSorted = (flags & FLAG_IS_LEVEL_ZERO_SORTED) !== 0;
  }

  // ---------------------------------------------------------------------------------------------
  // internals

  /** @internal */
  protected normalizeSplitPoints(splitPoints: readonly T[]): T[] {
    const r = new Array<T>(splitPoints.length);
    for (let i = 0; i < splitPoints.length; i++) r[i] = this.ops.normalizeQuery(splitPoints[i]!);
    if (this.sortedView === null) checkSplitPoints(r, this.comparator, this.ops.floatingPoint);
    return r;
  }

  private checkNIncrease(increase: number): void {
    if (increase > Number.MAX_SAFE_INTEGER - this.n) {
      throw new RangeError('n would exceed 2^53 - 1');
    }
  }

  private allocateItems(): void {
    if (this.items === null) this.items = this.ops.alloc(this.itemsSize);
  }

  private resetSortedView(): void {
    this.sortedView = null;
  }

  private setupSortedView(): QuantilesSortedView<T> {
    if (this.sortedView === null) this.sortedView = this.getSortedView();
    return this.sortedView;
  }

  private updateMinMax(item: T): void {
    if (this.isEmpty()) {
      this.minItem = item;
      this.maxItem = item;
    } else {
      if (this.comparator(item, this.minItem!) < 0) this.minItem = item;
      if (this.comparator(this.maxItem!, item) < 0) this.maxItem = item;
    }
  }

  private insertLevelZero(item: T): void {
    const index = this.internalUpdate();
    this.items![index] = item;
  }

  private internalUpdate(): number {
    this.allocateItems();
    if (this.levels[0] === 0) {
      if (this.itemsSize < this.k) {
        this.growItems(Math.min(this.itemsSize * GROWTH_FACTOR, this.k));
      } else {
        this.compressWhileUpdating();
      }
    }
    this.n++;
    this.isLevelZeroSorted = false;
    return --this.levels[0]!;
  }

  /** A sketch holding `weight` copies of the item exactly: one copy at each level whose bit is set. */
  private createWeighted(item: T, weight: number): KllSketchBase<T> {
    const sketch = this.createEmpty(this.k);
    let numLevels = 0;
    for (let w = weight; w >= 1; w = Math.floor(w / 2)) numLevels++;
    const levels = new Uint32Array(numLevels + 2);
    let w = weight;
    for (let level = 0; level < numLevels; level++) {
      levels[level + 1] = levels[level]! + (w % 2);
      w = Math.floor(w / 2);
    }
    const size = levels[numLevels]!;
    const items = this.ops.alloc(size);
    for (let i = 0; i < size; i++) items[i] = item;
    sketch.numLevels = numLevels;
    sketch.isLevelZeroSorted = true;
    sketch.n = weight;
    sketch.levels = levels;
    sketch.items = items;
    sketch.itemsSize = size;
    sketch.minItem = item;
    sketch.maxItem = item;
    return sketch;
  }

  private ensureLevelsSize(size: number): void {
    if (this.levels.length < size) {
      const nl = new Uint32Array(Math.max(size, this.levels.length * 2));
      nl.set(this.levels);
      this.levels = nl;
    }
  }

  // The following code is only valid in the special case of exactly reaching capacity while updating.
  // It cannot be used while merging, while reducing k, or anything else.
  private compressWhileUpdating(): void {
    const level = this.findLevelToCompact();

    // It is important to add the new top level right here. Be aware that this operation
    // grows the buffer and shifts the data and also the boundaries of the data and grows the
    // levels array and increments numLevels
    if (level === this.numLevels - 1) this.addEmptyTopLevelToCompletelyFullSketch();

    const levels = this.levels;
    const items = this.items!;
    const rawBeg = levels[level]!;
    const rawLim = levels[level + 1]!;
    // +2 is OK because we already added a new top level if necessary
    const popAbove = levels[level + 2]! - rawLim;
    const rawPop = rawLim - rawBeg;
    const oddPop = isOdd(rawPop);
    const adjBeg = oddPop ? rawBeg + 1 : rawBeg;
    const adjPop = oddPop ? rawPop - 1 : rawPop;
    const halfAdjPop = adjPop / 2;

    // level zero might not be sorted, so we must sort it if we wish to compact it
    if (level === 0 && !this.isLevelZeroSorted) {
      this.ops.sortRange(items, adjBeg, adjBeg + adjPop, this.comparator);
    }
    if (popAbove === 0) {
      randomlyHalveUp(items, adjBeg, adjPop, this.random);
    } else {
      randomlyHalveDown(items, adjBeg, adjPop, this.random);
      mergeSortedArrays(items, adjBeg, halfAdjPop, rawLim, popAbove, adjBeg + halfAdjPop, this.comparator);
    }
    levels[level + 1] = levels[level + 1]! - halfAdjPop; // adjust boundaries of the level above
    if (oddPop) {
      levels[level] = levels[level + 1]! - 1; // the current level now contains one item
      if (levels[level] !== rawBeg) items[levels[level]!] = items[rawBeg]!; // namely this leftover guy
    } else {
      levels[level] = levels[level + 1]!; // the current level is now empty
    }

    // verify that we freed up halfAdjPop array slots just below the current level
    if (levels[level] !== rawBeg + halfAdjPop) throw new Error('compaction error');

    // finally, we need to shift up the data in the levels below
    // so that the freed-up space can be used by level zero
    if (level > 0) {
      const amount = rawBeg - levels[0]!;
      items.copyWithin(levels[0]! + halfAdjPop, levels[0]!, levels[0]! + amount);
      for (let lvl = 0; lvl < level; lvl++) levels[lvl] = levels[lvl]! + halfAdjPop;
    }
  }

  private findLevelToCompact(): number {
    let level = 0;
    for (;;) {
      if (level >= this.numLevels) throw new Error('capacity calculation error');
      const pop = this.levels[level + 1]! - this.levels[level]!;
      const cap = levelCapacity(this.k, this.numLevels, level, this.m);
      if (pop >= cap) return level;
      level++;
    }
  }

  private addEmptyTopLevelToCompletelyFullSketch(): void {
    const curTotalCap = this.levels[this.numLevels]!;

    // make sure that we are following a certain growth scheme
    if (this.levels[0] !== 0) throw new Error('full sketch expected');
    if (this.itemsSize !== curTotalCap) throw new Error('current capacity mismatch');

    this.ensureLevelsSize(this.numLevels + 2);
    const levels = this.levels;
    const deltaCap = levelCapacity(this.k, this.numLevels + 1, 0, this.m);
    const newTotalCap = curTotalCap + deltaCap;

    // move (and shift) the current data into the new buffer
    const newBuf = this.ops.alloc(newTotalCap);
    this.ops.copy(this.items!, 0, curTotalCap, newBuf, deltaCap);
    this.items = newBuf;
    this.itemsSize = newTotalCap;

    // this loop includes the old "extra" index at the top
    for (let i = 0; i <= this.numLevels; i++) levels[i] = levels[i]! + deltaCap;
    if (levels[this.numLevels] !== newTotalCap) throw new Error('new capacity mismatch');
    this.numLevels++;
    levels[this.numLevels] = newTotalCap; // initialize the new "extra" index at the top
  }

  // Grows the items buffer of a one-level sketch when it is full and smaller than k.
  // Compaction starts only when the buffer is full at k items, so growing does not change the result.
  private growItems(newSize: number): void {
    const delta = newSize - this.itemsSize;
    const newItems = this.ops.alloc(newSize);
    this.ops.copy(this.items!, this.levels[0]!, this.levels[1]!, newItems, this.levels[0]! + delta);
    this.items = newItems;
    this.itemsSize = newSize;
    this.levels[0] = this.levels[0]! + delta;
    this.levels[1] = this.levels[1]! + delta;
  }

  private sortLevelZero(): void {
    if (!this.isLevelZeroSorted) {
      if (this.items !== null)
        this.ops.sortRange(this.items, this.levels[0]!, this.levels[1]!, this.comparator);
      this.isLevelZeroSorted = true;
    }
  }

  private mergeHigherLevels(other: KllSketchBase<T>, finalN: number): void {
    const tmpNumItems = this.getNumRetained() + other.getNumRetainedAboveLevelZero();
    const workbuf = this.ops.alloc(tmpNumItems);
    const ub = ubOnNumLevels(finalN);
    const workLevelsSize = ub + 2; // ub+1 does not work
    const worklevels = new Uint32Array(workLevelsSize);
    const outlevels = new Uint32Array(workLevelsSize);

    const provisionalNumLevels = Math.max(this.numLevels, other.numLevels);

    worklevels[0] = 0;
    worklevels[1] = this.safeLevelSize(0); // the level zero items of other were already inserted into this
    for (let lvl = 1; lvl < provisionalNumLevels; lvl++) {
      worklevels[lvl + 1] = worklevels[lvl]! + this.safeLevelSize(lvl) + other.safeLevelSize(lvl);
    }

    this.populateWorkArrays(other, workbuf, worklevels, provisionalNumLevels);

    const result = generalCompress(
      this.k,
      this.m,
      provisionalNumLevels,
      workbuf,
      worklevels,
      outlevels,
      this.isLevelZeroSorted,
      this.comparator,
      this.random,
      (buf, from, to) => this.ops.sortRange(buf, from, to, this.comparator),
    );
    // ub can sometimes be much bigger
    if (result.finalNumLevels > ub) throw new Error('merge error');

    // now we need to transfer the results back into "this" sketch
    if (result.finalCapacity !== this.itemsSize) {
      this.items = this.ops.alloc(result.finalCapacity);
      this.itemsSize = result.finalCapacity;
    }
    const freeSpaceAtBottom = result.finalCapacity - result.finalNumItems;
    this.ops.copy(
      workbuf,
      outlevels[0]!,
      outlevels[0]! + result.finalNumItems,
      this.items!,
      freeSpaceAtBottom,
    );

    this.ensureLevelsSize(result.finalNumLevels + 2);
    const offset = freeSpaceAtBottom - outlevels[0]!;
    for (let lvl = 0; lvl <= result.finalNumLevels; lvl++) this.levels[lvl] = outlevels[lvl]! + offset;
    this.numLevels = result.finalNumLevels;
  }

  // worklevels must already hold the level boundaries in workbuf
  private populateWorkArrays(
    other: KllSketchBase<T>,
    workbuf: ItemBuffer<T>,
    worklevels: Uint32Array,
    provisionalNumLevels: number,
  ): void {
    const ops = this.ops;
    // the level zero items of other were already inserted into this;
    // each level of other goes after the items of this sketch at that level
    for (let lvl = 1; lvl < provisionalNumLevels; lvl++) {
      const otherPop = other.safeLevelSize(lvl);
      if (otherPop > 0) {
        const dst = worklevels[lvl]! + this.safeLevelSize(lvl);
        const from = other.levels[lvl]!;
        ops.copy(other.items!, from, from + otherPop, workbuf, dst);
      }
    }
    const items = this.items!;
    ops.copy(items, this.levels[0]!, this.levels[1]!, workbuf, 0);
    for (let lvl = 1; lvl < provisionalNumLevels; lvl++) {
      const selfPop = this.safeLevelSize(lvl);
      if (selfPop > 0) {
        mergeSortedArraysIntoGap(
          items,
          this.levels[lvl]!,
          selfPop,
          workbuf,
          worklevels[lvl]!,
          other.safeLevelSize(lvl),
          this.comparator,
        );
      }
    }
  }

  private assertCorrectTotalWeight(): void {
    const total = sumTheSampleWeights(this.numLevels, this.levels);
    if (total !== this.n) throw new Error('Total weight does not match N');
  }

  private safeLevelSize(level: number): number {
    if (level >= this.numLevels) return 0;
    return this.levels[level + 1]! - this.levels[level]!;
  }

  private getNumRetainedAboveLevelZero(): number {
    if (this.numLevels === 1) return 0;
    return this.levels[this.numLevels]! - this.levels[1]!;
  }

  private isMinRetained(): boolean {
    const items = this.items!;
    for (let level = 0; level < this.numLevels; level++) {
      if (this.levels[level]! < this.levels[level + 1]!) {
        // minItem is the smallest item of the stream, so minItem <= item,
        // and !(minItem < item) means that item == minItem
        if (!(this.comparator(this.minItem!, items[this.levels[level]!]!) < 0)) return true;
      }
    }
    return false;
  }
}

/** Options of {@link KllSketch}. */
export interface KllSketchOptions<T> {
  /** Parameter k (8..65535, default 200): larger k gives smaller error and a larger sketch. */
  k?: number;
  /** Total order of the items. */
  comparator: Comparator<T>;
  /** Source of random bits for compaction (default Math.random). */
  random?: RandomSource;
}

/** Options of {@link KllSketch.deserialize}. */
export interface KllSketchDeserializeOptions<T> {
  /** Item deserializer, matching the SerDe used to serialize. */
  serde: SerDe<T>;
  /** Total order of the items. */
  comparator: Comparator<T>;
  /** Source of random bits for subsequent compactions (default Math.random). */
  random?: RandomSource;
}

/**
 * KLL sketch of generic items ordered by a comparator, for example strings:
 *
 * ```ts
 * const sketch = new KllSketch<string>({ comparator: stringComparator });
 * sketch.update('apple');
 * const bytes = sketch.serialize(new StringSerDe());
 * const copy = KllSketch.deserialize(bytes, { serde: new StringSerDe(), comparator: stringComparator });
 * ```
 *
 * Binary compatible with C++ `kll_sketch<T>` and Java `KllItemsSketch` given a matching SerDe.
 * Use {@link KllDoublesSketch}, {@link KllFloatsSketch} or {@link KllIntsSketch} for numbers.
 * @typeParam T - item type
 */
export class KllSketch<T> extends KllSketchBase<T> {
  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [8, 65535]
   */
  constructor(options: KllSketchOptions<T>) {
    if (options === null || typeof options !== 'object') throw new TypeError('options are required');
    super(
      options.k ?? KLL_DEFAULT_K,
      options.comparator,
      options.random ?? defaultRandom,
      genericItemOps as ItemOps<T>,
    );
  }

  /** @internal */
  protected override createEmpty(k: number): KllSketch<T> {
    return new KllSketch<T>({ k, comparator: this.comparator, random: this.random });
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
   * Deserializes a sketch (serial versions 1 and 2, as written by C++ and Java).
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize<T>(bytes: Uint8Array, options: KllSketchDeserializeOptions<T>): KllSketch<T> {
    if (options === null || typeof options !== 'object') throw new TypeError('options are required');
    const serde = requireSerDe(options.serde);
    const sketch = new KllSketch<T>({ comparator: options.comparator, random: options.random });
    sketch.loadFrom(bytes, serde);
    return sketch;
  }

  /**
   * Upper bound on the serialized size of a sketch with the given parameters.
   * @param k - parameter k
   * @param n - stream length
   * @param maxItemSizeBytes - maximum serialized size of an item
   */
  static getMaxSerializedSizeBytes(k: number, n: number, maxItemSizeBytes: number): number {
    return maxSerializedSizeBytes(k, n, maxItemSizeBytes);
  }
}

/** @internal */
export function maxSerializedSizeBytes(k: number, n: number, itemSizeBytes: number): number {
  const numLevels = ubOnNumLevels(n);
  const maxNumRetained = computeTotalCapacity(k, KLL_DEFAULT_M, numLevels);
  // the last integer in the levels array is not serialized because it can be derived
  return DATA_START + numLevels * 4 + (maxNumRetained + 2) * itemSizeBytes;
}
