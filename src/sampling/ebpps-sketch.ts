/*
 * EBPPS: Exact and Bounded, Probability Proportional to Size sampling.
 * Ported from C++ sampling/include/ebpps_sketch{,_impl}.hpp (Jon Malkin), with reference to Java
 * org.apache.datasketches.sampling.EbppsItemsSketch.
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { checkedWeightSum } from '../common/weight';
import { defaultRandom, type RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import { EbppsSample, fracPart } from './ebpps-sample';
import { formatDouble } from '../common/format';
import { checkIntRange, requireSerde } from './sampling-util';

/** Maximum value of the EBPPS parameter k (2^31 - 2). */
export const EBPPS_MAX_K = 2147483646;

const PREAMBLE_LONGS_EMPTY = 1;
const PREAMBLE_LONGS_FULL = 5; // C is part of sample
const SER_VER = 1;
const FAMILY_ID = 19;
const EMPTY_FLAG_MASK = 4;
const HAS_PARTIAL_ITEM_MASK = 8;

/** Options for {@link EbppsSketch}. */
export interface EbppsSketchOptions {
  /** Maximum expected number of samples, 1 <= k <= 2^31 - 2. */
  k: number;
  /** Source of randomness (default: Math.random). */
  random?: RandomSource;
}

/** Options for {@link EbppsSketch.deserialize}. */
export interface EbppsDeserializeOptions<T> {
  /** Item deserializer matching the one used to serialize. */
  serde: SerDe<T>;
  /** Source of randomness for subsequent operations (default: Math.random). */
  random?: RandomSource;
}

/**
 * EBPPS sketch: a sample of at most k items where every item's inclusion probability is exactly
 * proportional to its weight, whenever that is feasible (Hentschel, Haas, Tian). The sample size
 * C is a real number <= k: the sample holds floor(C) full items plus possibly one partial item
 * that is included in a realized sample with probability frac(C). Realizing a sample
 * ({@link getResult} or iteration) therefore consumes randomness.
 *
 * Binary compatible with C++ `ebpps_sketch<T>` and Java `EbppsItemsSketch<T>`.
 *
 * @typeParam T - item type; serialization requires a matching {@link SerDe}.
 */
export class EbppsSketch<T> {
  private k: number; // max size of sketch, in items
  private n = 0; // total number of items processed by the sketch
  private cumulativeWt = 0.0; // total weight of items processed by the sketch
  private wtMax = 0.0; // maximum weight seen so far
  private rho = 1.0; // latest scaling parameter for downsampling
  private sample: EbppsSample<T>; // current state of the sample
  private readonly tmp: EbppsSample<T>; // temporary sample of size 1 used in updates
  private readonly random: RandomSource;

  /**
   * Creates an empty sketch.
   * @throws RangeError if k is not an integer in [1, 2^31 - 2]
   */
  constructor(options: EbppsSketchOptions) {
    checkIntRange('k', options.k, 1, EBPPS_MAX_K);
    this.k = options.k;
    this.random = options.random ?? defaultRandom;
    this.sample = new EbppsSample<T>(this.random);
    this.tmp = new EbppsSample<T>(this.random);
  }

  /** Returns the configured maximum sample size k. */
  getK(): number {
    return this.k;
  }

  /** Returns the number of items processed (zero-weight items are ignored). */
  getN(): number {
    return this.n;
  }

  /** Returns the cumulative weight of the items processed. */
  getCumulativeWeight(): number {
    return this.cumulativeWt;
  }

  /** Returns the expected sample size C (a real number <= k). */
  getC(): number {
    return this.sample.c;
  }

  /** Alias of {@link getC}: the expected sample size C-hat. */
  getCHat(): number {
    return this.sample.c;
  }

  /** Returns true if the sketch has not processed any items. */
  isEmpty(): boolean {
    return this.n === 0;
  }

  /** Returns the number of retained items: the full items plus the partial item, if any. */
  getNumRetainedItems(): number {
    return this.sample.getNumRetainedItems();
  }

  /**
   * Presents an item with the given weight. Zero-weight items are ignored.
   * @param weight - non-negative finite weight (default 1)
   * @throws RangeError if the weight is negative, NaN or infinite
   */
  update(item: T, weight = 1.0): void {
    if (typeof weight !== 'number') throw new TypeError('weight must be a number');
    if (weight < 0.0 || Number.isNaN(weight) || !Number.isFinite(weight)) {
      throw new RangeError(`Item weights must be nonnegative and finite. Found: ${weight}`);
    }
    if (weight === 0.0) return;

    const newCumWt = checkedWeightSum(this.cumulativeWt, weight);
    const newWtMax = Math.max(this.wtMax, weight);
    const newRho = Math.min(1.0 / newWtMax, this.k / newCumWt);
    if (!Number.isFinite(newRho) || newRho <= 0) {
      throw new RangeError('Weight is outside the supported EBPPS range');
    }
    if (!Number.isSafeInteger(this.n + 1)) throw new RangeError('Item count exceeds the safe integer range');

    if (this.cumulativeWt > 0.0) this.sample.downsample(newRho / this.rho);

    this.tmp.replaceContent(item, Math.min(1, newRho * weight));
    this.sample.merge(this.tmp);
    this.sample.limit(this.k);

    this.cumulativeWt = newCumWt;
    this.wtMax = newWtMax;
    this.rho = newRho;
    ++this.n;
  }

  /**
   * Merges another sketch into this one. The smaller (by cumulative weight) sketch is always
   * merged into the larger; the resulting k is the minimum of both. The other sketch is not
   * modified.
   */
  merge(other: EbppsSketch<T>): void {
    if (other.cumulativeWt === 0.0) return;
    checkedWeightSum(this.cumulativeWt, other.cumulativeWt);
    if (!Number.isSafeInteger(this.n + other.n))
      throw new RangeError('Item count exceeds the safe integer range');
    if (other === this) other = other.copy(this.random);
    if (other.cumulativeWt > this.cumulativeWt) {
      // need to swap this with other: make a copy of other, merge this into it, take the result
      const copy = other.copy(this.random);
      copy.internalMerge(this);
      this.k = copy.k;
      this.n = copy.n;
      this.cumulativeWt = copy.cumulativeWt;
      this.wtMax = copy.wtMax;
      this.rho = copy.rho;
      this.sample = copy.sample;
    } else {
      this.internalMerge(other);
    }
  }

  // assumes that other.cumulativeWt <= this.cumulativeWt, which must be checked before calling
  private internalMerge(other: EbppsSketch<T>): void {
    const otherSample = other.sample;
    const finalCumWt = this.cumulativeWt + other.cumulativeWt;
    const newWtMax = Math.max(this.wtMax, other.wtMax);
    this.k = Math.min(this.k, other.k);
    const newN = this.n + other.n;

    // A swapped-in sketch may need to fit the empty destination's smaller k.
    if (other.n === 0) {
      const newRho = Math.min(1.0 / this.wtMax, this.k / this.cumulativeWt);
      this.sample.downsample(newRho / this.rho);
      this.sample.limit(this.k);
      this.rho = newRho;
      return;
    }

    // Insert other's items with the cumulative weight split between the input items. We repeat
    // the same process for full items and the partial item, scaling the input weight
    // appropriately. We handle all C input items, meaning we always process the partial item
    // using a scaled down weight.
    const avgWt = other.cumulativeWt / otherSample.c;
    const items = otherSample.data.slice();
    for (let i = 0; i < items.length; ++i) {
      // newWtMax is pre-computed
      const sum = this.cumulativeWt + avgWt;
      const newCumWt = Number.isFinite(sum) ? sum : finalCumWt;
      const newRho = Math.min(1.0 / newWtMax, this.k / newCumWt);
      if (this.cumulativeWt > 0.0) this.sample.downsample(newRho / this.rho);
      this.tmp.replaceContent(items[i]!, Math.min(1, newRho * avgWt));
      this.sample.merge(this.tmp);
      this.sample.limit(this.k);
      this.cumulativeWt = newCumWt;
      this.rho = newRho;
    }

    // insert partial item with weight scaled by the fractional part of C
    if (otherSample.hasPartial) {
      const otherCFrac = fracPart(otherSample.c);
      const sum = this.cumulativeWt + otherCFrac * avgWt;
      const newCumWt = Number.isFinite(sum) ? sum : finalCumWt;
      const newRho = Math.min(1.0 / newWtMax, this.k / newCumWt);
      if (this.cumulativeWt > 0.0) this.sample.downsample(newRho / this.rho);
      this.tmp.replaceContent(otherSample.partialItem as T, Math.min(1, newRho * otherCFrac * avgWt));
      this.sample.merge(this.tmp);
      this.sample.limit(this.k);
      this.cumulativeWt = newCumWt;
      this.rho = newRho;
    }

    // avoid numeric issues by setting cumulative weight to the pre-computed value
    this.cumulativeWt = finalCumWt;
    this.wtMax = newWtMax;
    this.rho = Math.min(1.0 / newWtMax, this.k / finalCumWt);
    this.n = newN;
  }

  private copy(random: RandomSource): EbppsSketch<T> {
    const sk = new EbppsSketch<T>({ k: this.k, random });
    sk.n = this.n;
    sk.cumulativeWt = this.cumulativeWt;
    sk.wtMax = this.wtMax;
    sk.rho = this.rho;
    sk.sample = this.sample.copy(random);
    return sk;
  }

  /**
   * Returns a random realization of the sample: all full items, plus the partial item with
   * probability frac(C). Each call may return a different result.
   */
  getResult(): T[] {
    return this.sample.getSample();
  }

  /**
   * Iterates over a random realization of the sample (the partial item is included with
   * probability frac(C), decided when iteration starts).
   */
  *[Symbol.iterator](): IterableIterator<T> {
    const sample = this.sample;
    const usePartial = sample.drawUsePartial();
    if (sample.c === 0.0) return;
    const data = sample.data;
    for (let i = 0; i < data.length; ++i) yield data[i]!;
    if (usePartial && sample.hasPartial) yield sample.partialItem as T;
  }

  /** Resets the sketch to the empty state, keeping k. */
  reset(): void {
    this.n = 0;
    this.cumulativeWt = 0.0;
    this.wtMax = 0.0;
    this.rho = 1.0;
    this.sample.reset();
  }

  // ------------------------------------------------------------------------------------------
  // Serialization
  // ------------------------------------------------------------------------------------------

  /** Returns the number of bytes {@link serialize} would produce with the given SerDe. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    if (this.isEmpty()) return PREAMBLE_LONGS_EMPTY << 3;
    let num = (PREAMBLE_LONGS_FULL << 3) + 8;
    for (const item of this.sample.data) num += serde.sizeOfItem(item);
    if (this.sample.hasPartial) num += serde.sizeOfItem(this.sample.partialItem as T);
    return num;
  }

  /** Serializes the sketch in the binary format shared with C++ and Java. */
  serialize(serde: SerDe<T>): Uint8Array {
    const empty = this.isEmpty();
    const w = new ByteWriter(empty ? 8 : 48 + this.sample.getNumRetainedItems() * 8);
    let flags = 0;
    if (empty) {
      flags |= EMPTY_FLAG_MASK;
    } else {
      flags |= this.sample.hasPartial ? HAS_PARTIAL_ITEM_MASK : 0;
    }
    w.u8(empty ? PREAMBLE_LONGS_EMPTY : PREAMBLE_LONGS_FULL)
      .u8(SER_VER)
      .u8(FAMILY_ID)
      .u8(flags)
      .u32(this.k);
    if (!empty) {
      w.u64n(this.n).f64(this.cumulativeWt).f64(this.wtMax).f64(this.rho);
      w.f64(this.sample.c);
      const items = this.sample.data.slice();
      if (this.sample.hasPartial) items.push(this.sample.partialItem as T);
      serde.serialize(w, items);
    }
    return w.toBytes();
  }

  /**
   * Deserializes a sketch produced by this library, C++ or Java.
   * @param options - the item SerDe (and the random source for later operations)
   * @throws SketchFormatError if the bytes are malformed or truncated
   * @throws TypeError if the options or their serde are missing
   */
  static deserialize<T>(bytes: Uint8Array, options: EbppsDeserializeOptions<T>): EbppsSketch<T> {
    const serde = requireSerde(options);
    const random = options.random ?? defaultRandom;
    const rd = new ByteReader(bytes);
    rd.need(8, 'EBPPS preamble');
    const preLongs = rd.u8();
    const serVer = rd.u8();
    const familyId = rd.u8();
    const flags = rd.u8();
    const k = rd.u32();

    if (k === 0 || k > EBPPS_MAX_K) {
      throw new SketchFormatError(`k must be strictly positive and less than ${EBPPS_MAX_K}. Found: ${k}`);
    }
    const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
    const hasPartialFlag = (flags & HAS_PARTIAL_ITEM_MASK) !== 0;
    if (isEmpty) {
      if (preLongs !== PREAMBLE_LONGS_EMPTY) {
        throw new SketchFormatError(
          `Possible corruption: Preamble longs must be ${PREAMBLE_LONGS_EMPTY} for an empty sketch. Found: ${preLongs}`,
        );
      }
      if (hasPartialFlag) {
        throw new SketchFormatError(
          'Possible corruption: Empty sketch must not contain indications of the presence of any item',
        );
      }
    } else if (preLongs !== PREAMBLE_LONGS_FULL) {
      throw new SketchFormatError(
        `Possible corruption: Preamble longs must be ${PREAMBLE_LONGS_FULL} for a non-empty sketch. Found: ${preLongs}`,
      );
    }
    if (familyId !== FAMILY_ID) {
      throw new SketchFormatError(
        `Possible corruption: EBPPS Sketch family id must be ${FAMILY_ID}. Found: ${familyId}`,
      );
    }
    if (serVer !== SER_VER) {
      throw new SketchFormatError(
        `Possible corruption: EBPPS serialization version must be ${SER_VER}. Found: ${serVer}`,
      );
    }

    const sk = new EbppsSketch<T>({ k, random });
    if (isEmpty) return sk;

    rd.need((PREAMBLE_LONGS_FULL << 3) - 8 + 8, 'EBPPS preamble');
    // A non-empty sketch has seen at least one item of positive finite weight, so (stricter than
    // C++ and Java, which accept zeros here) n >= 1, 0 < maxWt <= cumWt, and
    // rho = min(1 / maxWt, k / cumWt) and C are positive: a zero or -0 rho would be divided by.
    const n = rd.u64n('n');
    if (n === 0) throw new SketchFormatError('Possible Corruption: non-empty sketch with n = 0');
    const cumulativeWt = rd.f64();
    if (!(cumulativeWt > 0.0) || !Number.isFinite(cumulativeWt)) {
      throw new SketchFormatError(`Possible Corruption: cumWt must be positive and finite: ${cumulativeWt}`);
    }
    const wtMax = rd.f64();
    if (!(wtMax > 0.0 && wtMax <= cumulativeWt)) {
      throw new SketchFormatError(`Possible Corruption: maxWt must be in (0, cumWt]: ${wtMax}`);
    }
    const rho = rd.f64();
    // Rho is an inverse weight and can exceed 1 when all weights are below 1.
    if (!(rho > 0.0) || !Number.isFinite(rho)) {
      throw new SketchFormatError(`Possible Corruption: rho must be positive and finite: ${rho}`);
    }
    const expectedRho = Math.min(1.0 / wtMax, k / cumulativeWt);
    if (!Number.isFinite(expectedRho) || Math.abs(rho - expectedRho) > 1e-12 * expectedRho) {
      throw new SketchFormatError(`Possible Corruption: rho does not match the weights: ${rho}`);
    }

    // C is part of the sample, not the preamble; it may be very slightly larger than k
    const c = rd.f64();
    if (!(c > 0.0) || !(c < k + 1)) {
      throw new SketchFormatError(`Possible Corruption: c must be in (0, k]: ${c}`);
    }
    const expectedC = expectedRho * cumulativeWt;
    if (c - k > 1e-8 * k || Math.abs(c - expectedC) > 1e-8 * expectedC) {
      throw new SketchFormatError(`Possible Corruption: c does not match the weights: ${c}`);
    }
    const cInt = Math.trunc(c);
    const hasPartial = c - cInt !== 0.0;
    if (hasPartial !== hasPartialFlag) {
      throw new SketchFormatError('sketch fails internal consistency check');
    }
    const numItems = cInt + (hasPartial ? 1 : 0);
    if (numItems > n) throw new SketchFormatError('Possible Corruption: sample size exceeds n');
    const items = serde.deserialize(rd, numItems);
    if (items.length !== numItems)
      throw new SketchFormatError('SerDe returned an unexpected number of items');
    let partial: { item: T } | null = null;
    if (hasPartial) partial = { item: items.pop() as T };

    sk.n = n;
    sk.cumulativeWt = cumulativeWt;
    sk.wtMax = wtMax;
    sk.rho = rho;
    sk.sample = EbppsSample.fromState(random, items, partial, c);
    sk.sample.limit(k);
    return sk;
  }

  // ------------------------------------------------------------------------------------------
  // Strings
  // ------------------------------------------------------------------------------------------

  /** Returns a human-readable summary of the sketch (like C++ `to_string()`). */
  toString(): string {
    return (
      '### EBPPS Sketch SUMMARY:\n' +
      `   k            : ${this.k}\n` +
      `   n            : ${this.n}\n` +
      `   cum. weight  : ${formatDouble(this.cumulativeWt)}\n` +
      `   wt_mac       : ${formatDouble(this.wtMax)}\n` +
      `   rho          : ${formatDouble(this.rho)}\n` +
      `   C            : ${formatDouble(this.sample.c)}\n` +
      '### END SKETCH SUMMARY\n'
    );
  }

  /** Returns a listing of the full items and the partial item (like C++ `items_to_string()`). */
  itemsToString(): string {
    return '### Sketch Items\n' + this.sample.toString();
  }
}
