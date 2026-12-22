/*
 * Frequent Items sketch (Misra-Gries / "space saving" family with reverse purge).
 * Port of datasketches-cpp `fi/include/frequent_items_sketch*.hpp` (based on Java
 * `org.apache.datasketches.frequencies.ItemsSketch`). The serialized form (family 10, serial
 * version 1) is shared with Java and Python.
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { SerDe } from '../common/serde';
import { formatDouble } from '../common/format';
import { checkedWeightSum } from '../common/weight';
import { cppSort } from './cpp-sort';
import { defaultItemHasher, type FrequentItemsHasher } from './item-hashers';
import { mapCapacity, ReversePurgeHashMap } from './reverse-purge-hash-map';

const SERIAL_VERSION = 1;
const FAMILY_ID = 10;
const PREAMBLE_LONGS_EMPTY = 1;
const PREAMBLE_LONGS_NONEMPTY = 4;
const EPSILON_FACTOR = 3.5;
// Due to a historical mistake C++ and Java used different bits for "empty"; both are written
// and either is accepted.
const EMPTY_FLAGS = (1 << 0) | (1 << 2);
const LG_MIN_MAP_SIZE = 3;
const LG_MAX_MAP_SIZE = 30;

/**
 * Which error a frequent-items query avoids (the `errorType` of `getFrequentItems`).
 * - `NO_FALSE_POSITIVES`: include an item only if its lower bound exceeds the threshold, so every
 *   returned item is truly frequent (some frequent items may be missed).
 * - `NO_FALSE_NEGATIVES`: include an item if its upper bound exceeds the threshold, so no
 *   frequent item is missed (some returned items may not be frequent).
 */
export const FrequentItemsErrorType = {
  NO_FALSE_POSITIVES: 0,
  NO_FALSE_NEGATIVES: 1,
} as const;

/** One of {@link FrequentItemsErrorType}'s values. */
export type FrequentItemsErrorType = (typeof FrequentItemsErrorType)[keyof typeof FrequentItemsErrorType];

/** A row of the result of `getFrequentItems`. */
export interface FrequentItemsRow<T> {
  /** The item. */
  item: T;
  /** Estimated weight (frequency): lower bound + maximum error. */
  estimate: number;
  /** Guaranteed lower bound of the true weight. */
  lowerBound: number;
  /** Guaranteed upper bound of the true weight. */
  upperBound: number;
}

/**
 * Wire format of the weights: `'uint64'` (C++ default `W = uint64_t`, Java, Python: integer
 * weights, exact up to 2^53) or `'float64'` (C++ `W = double`: any finite non-negative weight).
 */
export type FrequentItemsWeightType = 'uint64' | 'float64';

/** Options of the {@link FrequentItemsSketch} constructor. */
export interface FrequentItemsSketchOptions<T> {
  /**
   * Log2 of the maximum size of the internal hash map (3 to 30). The map holds at most
   * 0.75 * 2^lgMaxMapSize items; the error of the sketch is at most 3.5 / 2^lgMaxMapSize times
   * the total weight.
   */
  lgMaxMapSize: number;
  /** Log2 of the starting size of the map (default 3); must not exceed lgMaxMapSize. */
  lgStartMapSize?: number;
  /**
   * Item hash and equality (default {@link defaultItemHasher}: strings, numbers, bigints and
   * booleans, hashed like C++ `std::hash` so images are byte-identical with C++ and Python).
   */
  hasher?: FrequentItemsHasher<T>;
  /** Wire format of the weights (default `'uint64'`). */
  weightType?: FrequentItemsWeightType;
}

/** Options of {@link FrequentItemsSketch.deserialize}. */
export interface FrequentItemsDeserializeOptions<T> {
  /** Reads the items. */
  serde: SerDe<T>;
  /** Item hash and equality (default {@link defaultItemHasher}). */
  hasher?: FrequentItemsHasher<T>;
  /** Wire format of the weights in the image (default `'uint64'`). */
  weightType?: FrequentItemsWeightType;
}

/**
 * Frequent Items sketch: finds the heavy hitters of a stream of (item, weight) pairs, with
 * guaranteed lower and upper bounds of the weight of every item.
 *
 * The sketch keeps at most 0.75 * 2^lgMaxMapSize items. When the map is full, an approximate
 * median of the counters is subtracted from all of them ("reverse purge") and added to the
 * maximum error (the offset). For any item, the true weight lies in
 * [getLowerBound(item), getUpperBound(item)], and the error is at most
 * `getEpsilon() * getTotalWeight()`.
 *
 * Items are compared by a {@link FrequentItemsHasher}. The default hashes strings, numbers and
 * bigints like C++ `std::hash` (GNU libstdc++), so sketches built from the same stream are
 * byte-identical with the C++ reference and the Python `frequent_strings_sketch`.
 *
 * @example
 * ```ts
 * const sk = new FrequentItemsSketch<string>({ lgMaxMapSize: 10 });
 * for (const word of words) sk.update(word);
 * const top = sk.getFrequentItems(FrequentItemsErrorType.NO_FALSE_POSITIVES);
 * const bytes = sk.serialize(new StringSerDe());
 * ```
 */
export class FrequentItemsSketch<T> {
  /** Smallest map size (log2). */
  static readonly LG_MIN_MAP_SIZE = LG_MIN_MAP_SIZE;

  private totalWeight = 0;
  private offset = 0;
  private map: ReversePurgeHashMap<T>;
  private readonly hasher: FrequentItemsHasher<T>;
  private readonly weightType: FrequentItemsWeightType;

  /**
   * Creates an empty sketch.
   * @throws RangeError for invalid options
   */
  constructor(options: FrequentItemsSketchOptions<T>) {
    const {
      lgMaxMapSize,
      lgStartMapSize = LG_MIN_MAP_SIZE,
      hasher = defaultItemHasher as FrequentItemsHasher<T>,
      weightType = 'uint64',
    } = options;
    if (!Number.isInteger(lgMaxMapSize) || lgMaxMapSize < 0 || lgMaxMapSize > LG_MAX_MAP_SIZE) {
      throw new RangeError(
        `lgMaxMapSize must be an integer of at most ${LG_MAX_MAP_SIZE}, got ${lgMaxMapSize}`,
      );
    }
    if (!Number.isInteger(lgStartMapSize) || lgStartMapSize < 0) {
      throw new RangeError(`lgStartMapSize must be a non-negative integer, got ${lgStartMapSize}`);
    }
    if (lgStartMapSize > lgMaxMapSize) {
      throw new RangeError('starting size must not be greater than maximum size');
    }
    if (weightType !== 'uint64' && weightType !== 'float64') {
      throw new RangeError(`weightType must be 'uint64' or 'float64', got ${String(weightType)}`);
    }
    if (typeof hasher?.equals !== 'function' || typeof hasher.hash !== 'function') {
      throw new TypeError('hasher must have hash() and equals() functions');
    }
    this.hasher = hasher;
    this.weightType = weightType;
    this.map = new ReversePurgeHashMap<T>(
      Math.max(lgStartMapSize, LG_MIN_MAP_SIZE),
      Math.max(lgMaxMapSize, LG_MIN_MAP_SIZE),
      hasher,
    );
  }

  /**
   * Epsilon of a sketch with the given maximum map size: 3.5 / 2^lgMaxMapSize.
   * @param lgMaxMapSize log2 of the planned maximum map size
   */
  static getEpsilon(lgMaxMapSize: number): number {
    return EPSILON_FACTOR / 2 ** lgMaxMapSize;
  }

  /**
   * A priori error estimate: getEpsilon(lgMaxMapSize) * estimatedTotalWeight.
   * @param lgMaxMapSize log2 of the planned maximum map size
   * @param estimatedTotalWeight the estimated total weight of the stream
   */
  static getAprioriError(lgMaxMapSize: number, estimatedTotalWeight: number): number {
    return FrequentItemsSketch.getEpsilon(lgMaxMapSize) * estimatedTotalWeight;
  }

  // ------------------------------------------------------------------------------------------
  // updates

  /**
   * Adds `weight` to the item. A weight of 0 is a no-op.
   * @param item the item
   * @param weight non-negative weight (default 1): a safe integer for `'uint64'` sketches, a
   *   finite number for `'float64'` sketches
   * @throws RangeError for an invalid weight
   */
  update(item: T, weight = 1): void {
    this.checkWeight(weight);
    if (weight === 0) return;
    const totalWeight = checkedWeightSum(this.totalWeight, weight, this.weightType === 'uint64');
    const map = this.map;
    const stage = this.weightType === 'float64' && totalWeight > Number.MAX_VALUE / 2;
    if (stage) this.map = map.copy();
    try {
      this.addWeight(item, weight, totalWeight);
    } catch (error) {
      if (stage) this.map = map;
      throw error;
    }
  }

  private addWeight(item: T, weight: number, totalWeight: number): void {
    const purged = this.map.adjustOrInsert(item, weight);
    this.offset = checkedWeightSum(this.offset, purged, this.weightType === 'uint64');
    this.totalWeight = totalWeight;
  }

  private checkWeight(weight: number): void {
    if (this.weightType === 'uint64') {
      if (!Number.isSafeInteger(weight)) throw new RangeError(`weight must be a safe integer, got ${weight}`);
      if (weight < 0) throw new RangeError('weight must be non-negative');
    } else {
      if (Number.isNaN(weight)) throw new RangeError('weight must be a valid number');
      if (weight < 0) throw new RangeError('weight must be non-negative');
      if (!Number.isFinite(weight)) throw new RangeError('weight must be finite');
    }
  }

  /**
   * Merges another sketch into this one (which keeps its own maximum map size). The other sketch
   * may have a different size, but must use the same weight type.
   * @throws Error if the weight types differ
   */
  merge(other: FrequentItemsSketch<T>): void {
    if (other.weightType !== this.weightType) {
      throw new Error(
        `Cannot merge sketches with different weight types: ${this.weightType}, ${other.weightType}`,
      );
    }
    if (other.isEmpty()) return;
    const mergedTotalWeight = checkedWeightSum(
      this.totalWeight,
      other.totalWeight,
      this.weightType === 'uint64',
    );
    const otherOffset = other.offset;
    const m = other.map;
    const indices = m.activeIndices();
    const items: T[] = new Array<T>(indices.length);
    const weights = new Float64Array(indices.length);
    for (let i = 0; i < indices.length; i++) {
      items[i] = m.keyAt(indices[i]!);
      weights[i] = m.valueAt(indices[i]!);
    }
    // Near the finite limit, adding counters in a different order can overflow even when the
    // combined totals are finite. Keep the original table until the merge succeeds.
    const map = this.map;
    const offset = this.offset;
    const totalWeight = this.totalWeight;
    const stage = this.weightType === 'float64' && mergedTotalWeight > Number.MAX_VALUE / 2;
    if (stage) this.map = map.copy();
    try {
      for (let i = 0; i < items.length; i++) {
        const weight = weights[i]!;
        if (weight !== 0) {
          const total = checkedWeightSum(this.totalWeight, weight, this.weightType === 'uint64');
          this.addWeight(items[i]!, weight, total);
        }
      }
      this.offset = checkedWeightSum(this.offset, otherOffset, this.weightType === 'uint64');
      this.totalWeight = mergedTotalWeight;
    } catch (error) {
      if (stage) {
        this.map = map;
        this.offset = offset;
        this.totalWeight = totalWeight;
      }
      throw error;
    }
  }

  /** Resets to the empty state; the maximum map size, hasher and weight type are kept. */
  reset(): void {
    this.map = new ReversePurgeHashMap<T>(LG_MIN_MAP_SIZE, this.map.getLgMaxSize(), this.hasher);
    this.totalWeight = 0;
    this.offset = 0;
  }

  // ------------------------------------------------------------------------------------------
  // queries

  /**
   * True if the sketch has seen no positive weight. A non-empty sketch may retain no items after
   * a purge removed all of them.
   */
  isEmpty(): boolean {
    return this.totalWeight === 0;
  }

  /** Number of items currently tracked. */
  getNumActiveItems(): number {
    return this.map.getNumActive();
  }

  /** Total weight of the stream (sum of all update weights). */
  getTotalWeight(): number {
    return this.totalWeight;
  }

  /** Estimated weight of the item: its counter plus the maximum error, or 0 if not tracked. */
  getEstimate(item: T): number {
    const w = this.map.get(item);
    return w > 0 ? w + this.offset : 0;
  }

  /** Guaranteed lower bound of the item's true weight (its counter, or 0 if not tracked). */
  getLowerBound(item: T): number {
    return this.map.get(item);
  }

  /** Guaranteed upper bound of the item's true weight: its counter plus the maximum error. */
  getUpperBound(item: T): number {
    return this.map.get(item) + this.offset;
  }

  /**
   * Upper bound on the error of getEstimate for any item: the maximum distance between the upper
   * and lower bounds (the sum of the purge offsets).
   */
  getMaximumError(): number {
    return this.offset;
  }

  /** Epsilon of this sketch (3.5 / maxMapSize): the error is at most epsilon * total weight. */
  getEpsilon(): number {
    return EPSILON_FACTOR / 2 ** this.map.getLgMaxSize();
  }

  /** Log2 of the maximum map size. */
  getLgMaxMapSize(): number {
    return this.map.getLgMaxSize();
  }

  /** Log2 of the current map size. */
  getLgCurMapSize(): number {
    return this.map.getLgCurSize();
  }

  /** Wire format of the weights. */
  getWeightType(): FrequentItemsWeightType {
    return this.weightType;
  }

  /**
   * Returns the frequent items, sorted by estimate in descending order (equal estimates are in
   * the same order as in C++).
   * - `NO_FALSE_NEGATIVES`: items whose upper bound exceeds the threshold (no Type II error)
   * - `NO_FALSE_POSITIVES`: items whose lower bound exceeds the threshold (no Type I error)
   * @param errorType which error to avoid
   * @param threshold weight threshold (default: {@link FrequentItemsSketch.getMaximumError})
   */
  getFrequentItems(errorType: FrequentItemsErrorType, threshold?: number): FrequentItemsRow<T>[] {
    if (
      errorType !== FrequentItemsErrorType.NO_FALSE_POSITIVES &&
      errorType !== FrequentItemsErrorType.NO_FALSE_NEGATIVES
    ) {
      throw new RangeError(`invalid error type: ${String(errorType)}`);
    }
    const t = threshold ?? this.offset;
    const rows: FrequentItemsRow<T>[] = [];
    const m = this.map;
    for (const index of m.activeIndices()) {
      const lb = m.valueAt(index);
      const ub = lb + this.offset;
      if (
        (errorType === FrequentItemsErrorType.NO_FALSE_NEGATIVES && ub > t) ||
        (errorType === FrequentItemsErrorType.NO_FALSE_POSITIVES && lb > t)
      ) {
        rows.push({ item: m.keyAt(index), estimate: ub, lowerBound: lb, upperBound: ub });
      }
    }
    cppSort(rows, (a, b) => a.estimate > b.estimate);
    return rows;
  }

  /** Iterates over the tracked items (in the internal order), as rows. */
  *[Symbol.iterator](): IterableIterator<FrequentItemsRow<T>> {
    const m = this.map;
    for (const index of m.activeIndices()) {
      const lb = m.valueAt(index);
      yield {
        item: m.keyAt(index),
        estimate: lb + this.offset,
        lowerBound: lb,
        upperBound: lb + this.offset,
      };
    }
  }

  // ------------------------------------------------------------------------------------------
  // serialization

  /** Serialized size in bytes (8 when empty). Looks at every item. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    if (this.isEmpty()) return PREAMBLE_LONGS_EMPTY * 8;
    let size = PREAMBLE_LONGS_NONEMPTY * 8 + this.map.getNumActive() * 8;
    const m = this.map;
    for (const index of m.activeIndices()) size += serde.sizeOfItem(m.keyAt(index));
    return size;
  }

  /**
   * Serializes the sketch: binary compatible with C++, Java and Python (with a compatible SerDe,
   * e.g. `StringSerDe` for strings or `Int64SerDe` for 64-bit integers).
   */
  serialize(serde: SerDe<T>): Uint8Array {
    const empty = this.isEmpty();
    const w = new ByteWriter(empty ? 8 : 32 + 16 * this.map.getNumActive());
    w.u8(empty ? PREAMBLE_LONGS_EMPTY : PREAMBLE_LONGS_NONEMPTY);
    w.u8(SERIAL_VERSION);
    w.u8(FAMILY_ID);
    w.u8(this.map.getLgMaxSize());
    w.u8(this.map.getLgCurSize());
    w.u8(empty ? EMPTY_FLAGS : 0);
    w.u16(0);
    if (!empty) {
      const m = this.map;
      const indices = m.activeIndices();
      w.u32(indices.length);
      w.u32(0);
      const writeWeight = this.weightType === 'uint64' ? (v: number) => w.u64n(v) : (v: number) => w.f64(v);
      writeWeight(this.totalWeight);
      writeWeight(this.offset);
      if (indices.length > 0) {
        const items: T[] = new Array<T>(indices.length);
        for (let i = 0; i < indices.length; i++) {
          writeWeight(m.valueAt(indices[i]!));
          items[i] = m.keyAt(indices[i]!);
        }
        serde.serialize(w, items);
      }
    }
    return w.toBytes();
  }

  /**
   * Deserializes a sketch written by this library, C++, Java or Python.
   * @param bytes the image
   * @param options the SerDe of the items, and optionally the hasher and the weight type
   * @throws SketchFormatError if the bytes are truncated or malformed
   */
  static deserialize<T>(
    bytes: Uint8Array,
    options: FrequentItemsDeserializeOptions<T>,
  ): FrequentItemsSketch<T> {
    const { serde, hasher, weightType = 'uint64' } = options;
    const r = new ByteReader(bytes);
    r.need(8, 'preamble');
    const preambleLongs = r.u8();
    const serialVersion = r.u8();
    const familyId = r.u8();
    const lgMaxSize = r.u8();
    const lgCurSize = r.u8();
    const flags = r.u8();
    r.skip(2);
    if (preambleLongs !== PREAMBLE_LONGS_EMPTY && preambleLongs !== PREAMBLE_LONGS_NONEMPTY) {
      throw new SketchFormatError(`Possible corruption: preamble longs must be 1 or 4: ${preambleLongs}`);
    }
    const emptyFlag = (flags & EMPTY_FLAGS) !== 0;
    const isEmpty = preambleLongs === PREAMBLE_LONGS_EMPTY;
    if (emptyFlag !== isEmpty) {
      throw new SketchFormatError(
        `Possible corruption: empty flag does not match preamble longs: flags ${flags}, preamble longs ${preambleLongs}`,
      );
    }
    if (serialVersion !== SERIAL_VERSION) {
      throw new SketchFormatError(`Possible corruption: serial version must be 1: ${serialVersion}`);
    }
    if (familyId !== FAMILY_ID) {
      throw new SketchFormatError(`Possible corruption: family ID must be ${FAMILY_ID}: ${familyId}`);
    }
    if (lgCurSize > lgMaxSize) {
      throw new SketchFormatError(
        `Possible corruption: expected lg_cur_size <= lg_max_size: ${lgCurSize} <= ${lgMaxSize}`,
      );
    }
    if (lgCurSize < LG_MIN_MAP_SIZE) {
      throw new SketchFormatError(`Possible corruption: lg_cur_size must not be less than 3: ${lgCurSize}`);
    }
    if (lgMaxSize > LG_MAX_MAP_SIZE) {
      throw new SketchFormatError(`unsupported lg_max_size ${lgMaxSize} (maximum ${LG_MAX_MAP_SIZE})`);
    }
    r.need(preambleLongs * 8 - 8, 'preamble');
    const opts: FrequentItemsSketchOptions<T> = {
      lgMaxMapSize: lgMaxSize,
      lgStartMapSize: lgCurSize,
      weightType,
    };
    if (hasher !== undefined) opts.hasher = hasher;
    if (isEmpty) return new FrequentItemsSketch<T>(opts);
    const numItems = r.u32();
    r.skip(4);
    const readWeight = weightType === 'uint64' ? () => r.u64n('weight') : () => r.f64();
    const totalWeight = readWeight();
    const offset = readWeight();
    if (!(totalWeight > 0) || !Number.isFinite(totalWeight)) {
      throw new SketchFormatError('Possible corruption: total weight of a non-empty sketch must be positive');
    }
    if (!(offset >= 0 && offset <= totalWeight) || !Number.isFinite(offset)) {
      throw new SketchFormatError('Possible corruption: invalid offset');
    }
    if (numItems > mapCapacity(lgCurSize)) {
      throw new SketchFormatError(`Possible corruption: ${numItems} items exceed the map capacity`);
    }
    r.need(8 * numItems, 'weights');
    const weights = new Float64Array(numItems);
    let retainedWeight = 0;
    const floating = weightType === 'float64';
    for (let i = 0; i < numItems; i++) {
      const wt = readWeight();
      if (!(wt >= 0) || !Number.isFinite(wt)) {
        throw new SketchFormatError(`Possible corruption: invalid weight ${wt}`);
      }
      weights[i] = wt;
      // Normalize before adding so a different iteration order cannot overflow the sum.
      retainedWeight += floating ? wt / totalWeight : wt;
    }
    const accountedWeight = retainedWeight + (floating ? offset / totalWeight : offset);
    const expectedWeight = floating ? 1 : totalWeight;
    // Floating-point totals and retained counters can have different addition orders.
    const tolerance = floating ? 1e-8 : 0;
    if (
      !Number.isFinite(accountedWeight) ||
      (!floating && !Number.isSafeInteger(accountedWeight)) ||
      accountedWeight - expectedWeight > tolerance ||
      (offset === 0 && Math.abs(retainedWeight - expectedWeight) > tolerance)
    ) {
      throw new SketchFormatError('Possible corruption: weights disagree with the total');
    }
    const items = serde.deserialize(r, numItems);
    if (items.length !== numItems)
      throw new SketchFormatError('SerDe returned an unexpected number of items');
    const sketch = new FrequentItemsSketch<T>(opts);
    for (let i = 0; i < numItems; i++) {
      const wt = weights[i]!;
      if (wt === 0) continue;
      try {
        const item = items[i]!;
        if (sketch.map.get(item) > 0) throw new SketchFormatError('Possible corruption: duplicate item');
        sketch.map.adjustOrInsert(item, wt);
      } catch (e) {
        if (e instanceof SketchFormatError) throw e;
        // map invariant errors (e.g. the drift limit) can only come from a malformed image
        if (e instanceof Error && !(e instanceof TypeError)) {
          throw new SketchFormatError(`Possible corruption: ${e.message}`);
        }
        throw e;
      }
    }
    sketch.totalWeight = totalWeight;
    sketch.offset = offset;
    return sketch;
  }

  /**
   * Human-readable summary (same text as C++ `to_string`).
   * @param printItems also list the items in descending order by estimate
   */
  toString(printItems = false): string {
    let s = '### Frequent items sketch summary:\n';
    s += `   lg cur map size  : ${this.map.getLgCurSize()}\n`;
    s += `   lg max map size  : ${this.map.getLgMaxSize()}\n`;
    s += `   num active items : ${this.getNumActiveItems()}\n`;
    s += `   total weight     : ${fmt(this.totalWeight)}\n`;
    s += `   max error        : ${fmt(this.offset)}\n`;
    s += '### End sketch summary\n';
    if (printItems) {
      const rows = [...this];
      cppSort(rows, (a, b) => a.estimate > b.estimate);
      s += '### Items in descending order by estimate\n';
      s += '   item, estimate, lower bound, upper bound\n';
      for (const row of rows) {
        s += `   ${fmt(row.item)}, ${fmt(row.estimate)}, ${fmt(row.lowerBound)}, ${fmt(row.upperBound)}\n`;
      }
      s += '### End items\n';
    }
    return s;
  }
}

/** Formats a value like C++ `ostream <<`: non-integral numbers with 6 significant digits. */
function fmt(v: unknown): string {
  return typeof v === 'number' && (!Number.isInteger(v) || Object.is(v, -0)) ? formatDouble(v) : String(v);
}
