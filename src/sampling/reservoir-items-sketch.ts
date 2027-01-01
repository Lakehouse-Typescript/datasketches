/*
 * Uniform reservoir sampling of generic items (Algorithm R).
 * Ported from Java org.apache.datasketches.sampling.ReservoirItemsSketch (Java-only family).
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { defaultRandom, type RandomSource } from '../common/random';
import type { ResizeFactor } from '../common/resize-factor';
import type { SerDe } from '../common/serde';
import { decodeReservoirSize } from './reservoir-size';
import {
  ceilLog2,
  checkIntRange,
  checkResizeFactor,
  getAdjustedSize,
  nextInt,
  pseudoHypergeometricLBonP,
  pseudoHypergeometricUBonP,
  requireSerde,
  startingSubMultiple,
  type SampleSubsetSummary,
} from './sampling-util';

/** Reservoir family id (Java `Family.RESERVOIR`). */
export const RESERVOIR_FAMILY_ID = 11;
/** Maximum number of items a reservoir sketch can be presented (2^48 - 1). */
export const RESERVOIR_MAX_ITEMS_SEEN = 0xffffffffffff;
/** Maximum reservoir size k (Java int range). */
export const RESERVOIR_MAX_K = 0x7fffffff;

const MIN_LG_ARR_ITEMS = 4;
const SER_VER = 2;
const EMPTY_FLAG_MASK = 4;
const PRELONGS_EMPTY = 1;
const PRELONGS_FULL = 2;

/** Options for {@link ReservoirItemsSketch}. */
export interface ReservoirSketchOptions {
  /** Maximum number of samples (reservoir size), 2 <= k <= 2^31 - 1. */
  k: number;
  /** Growth factor of the internal array while filling up (default `ResizeFactor.X8`). */
  resizeFactor?: ResizeFactor;
  /** Source of randomness (default: Math.random). */
  random?: RandomSource;
}

export type ReservoirSampleOptions = Pick<ReservoirSketchOptions, 'resizeFactor' | 'random'>;

/** Options for deserializing reservoir sketches and unions. */
export interface ReservoirDeserializeOptions {
  /** Source of randomness for subsequent updates (default: Math.random). */
  random?: RandomSource;
}

/** Options for deserializing {@link ReservoirItemsSketch} and `ReservoirItemsUnion`. */
export interface ReservoirItemsDeserializeOptions<T> extends ReservoirDeserializeOptions {
  /** Item deserializer matching the one used to serialize. */
  serde: SerDe<T>;
}

/** @internal Parsed common preamble of a serialized reservoir sketch. */
export interface ReservoirPreamble {
  preLongs: number;
  rf: ResizeFactor;
  isEmpty: boolean;
  k: number;
  n: number;
}

/** @internal Reads and validates the preamble of a serialized reservoir sketch. */
export function readReservoirPreamble(rd: ByteReader): ReservoirPreamble {
  rd.need(8, 'reservoir preamble');
  const first = rd.u8();
  const preLongs = first & 0x3f;
  const rf = ((first >>> 6) & 0x3) as ResizeFactor;
  const serVer = rd.u8();
  const familyId = rd.u8();
  const flags = rd.u8();
  const kPos = rd.position;
  let k = rd.u32();
  if (familyId !== RESERVOIR_FAMILY_ID) {
    throw new SketchFormatError(
      `Possible Corruption: family id must be ${RESERVOIR_FAMILY_ID} (RESERVOIR): ${familyId}`,
    );
  }
  if (preLongs !== PRELONGS_EMPTY && preLongs !== PRELONGS_FULL) {
    throw new SketchFormatError(`Possible corruption: invalid number of preamble longs: ${preLongs}`);
  }
  if (serVer !== SER_VER) {
    if (serVer === 1) {
      try {
        k = decodeReservoirSize(rd.bytes[kPos]! | (rd.bytes[kPos + 1]! << 8));
      } catch (e) {
        throw new SketchFormatError((e as Error).message);
      }
    } else {
      throw new SketchFormatError(`Possible Corruption: Ser Ver must be ${SER_VER}: ${serVer}`);
    }
  }
  const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
  if (k < 2 || k > RESERVOIR_MAX_K) {
    throw new SketchFormatError(`Possible Corruption: k must be at least 2: ${k}`);
  }
  let n = 0;
  if (!isEmpty) {
    if (preLongs !== PRELONGS_FULL) {
      throw new SketchFormatError(
        `Possible corruption: non-empty sketch with only ${PRELONGS_EMPTY} preLong`,
      );
    }
    n = rd.u64n('items seen');
    // no writer exceeds the capacity (Java's update() throws first)
    if (n > RESERVOIR_MAX_ITEMS_SEEN) {
      throw new SketchFormatError(`Possible Corruption: items seen ${n} exceeds ${RESERVOIR_MAX_ITEMS_SEEN}`);
    }
  }
  return { preLongs, rf, isEmpty, k, n };
}

/** @internal Writes the common reservoir preamble. */
export function writeReservoirPreamble(w: ByteWriter, k: number, n: number, rf: ResizeFactor): void {
  const empty = n === 0;
  const preLongs = empty ? PRELONGS_EMPTY : PRELONGS_FULL;
  w.u8((preLongs & 0x3f) | ((rf & 0x3) << 6));
  w.u8(SER_VER);
  w.u8(RESERVOIR_FAMILY_ID);
  w.u8(empty ? EMPTY_FLAG_MASK : 0);
  w.u32(k);
  if (!empty) w.u64n(n);
}

/** @internal Initial array allocation of a reservoir sketch (Java constructor / heapify). */
export function reservoirAllocSize(k: number, rf: number, n = 0): number {
  if (n >= k) return k;
  const ceilingLgK = ceilLog2(k);
  const minLg = n === 0 ? MIN_LG_ARR_ITEMS : Math.max(ceilLog2(n), MIN_LG_ARR_ITEMS);
  const initialLgSize = startingSubMultiple(ceilingLgK, rf, minLg);
  return getAdjustedSize(k, 2 ** initialLgSize);
}

/** @internal Shared subset-sum estimate for reservoir sketches. */
export function reservoirSubsetSum(
  numSamples: number,
  n: number,
  k: number,
  trueCount: number,
): SampleSubsetSummary {
  if (n === 0) return { lowerBound: 0, estimate: 0, upperBound: 0, totalSketchWeight: 0 };
  const samplingRate = numSamples / n;
  // if in exact mode, we can return an exact answer
  if (n <= k) {
    return {
      lowerBound: trueCount,
      estimate: trueCount,
      upperBound: trueCount,
      totalSketchWeight: numSamples,
    };
  }
  const lbTrueFraction = pseudoHypergeometricLBonP(numSamples, trueCount, samplingRate);
  const estimatedTrueFraction = (1.0 * trueCount) / numSamples;
  const ubTrueFraction = pseudoHypergeometricUBonP(numSamples, trueCount, samplingRate);
  return {
    lowerBound: n * lbTrueFraction,
    estimate: n * estimatedTrueFraction,
    upperBound: n * ubTrueFraction,
    totalSketchWeight: n,
  };
}

/** @internal Java `ResizeFactor.toString()` ("X8" etc.). */
export function resizeFactorName(rf: ResizeFactor): string {
  return `X${2 ** rf}`;
}

/**
 * Reservoir sampling sketch: a uniform random sample of at most k items from a stream, where every
 * item seen has the same probability k/n of being retained (Vitter's Algorithm R).
 *
 * Binary compatible with Java `ReservoirItemsSketch<T>` (serialization versions 1 and 2).
 *
 * @typeParam T - item type; serialization requires a matching {@link SerDe}.
 */
export class ReservoirItemsSketch<T> {
  private readonly k: number;
  private currItemsAlloc: number;
  private itemsSeen = 0;
  private readonly rf: ResizeFactor;
  private data: T[];
  private readonly random: RandomSource;

  /**
   * Creates an empty reservoir of size k.
   * @throws RangeError if k is not an integer in [2, 2^31 - 1]
   */
  constructor(options: ReservoirSketchOptions) {
    checkIntRange('k', options.k, 2, RESERVOIR_MAX_K);
    this.k = options.k;
    this.rf = checkResizeFactor(options.resizeFactor);
    this.random = options.random ?? defaultRandom;
    this.currItemsAlloc = reservoirAllocSize(this.k, this.rf);
    this.data = [];
  }

  /**
   * Creates a sketch from a predetermined set of samples, as if `n` items had been presented to
   * a reservoir of size `k` (Java package-private `newInstance(data, itemsSeen, rf, k)`).
   * @throws RangeError if the samples are inconsistent with n and k
   */
  static fromSamples<T>(
    samples: readonly T[],
    n: number,
    k: number,
    options: ReservoirSampleOptions = {},
  ): ReservoirItemsSketch<T> {
    checkIntRange('k', k, 2, RESERVOIR_MAX_K);
    checkIntRange('n', n, 0, RESERVOIR_MAX_ITEMS_SEEN);
    if (k < samples.length) {
      throw new RangeError(
        `Instantiating sketch with max size less than array length: ${k} max size, array of length ${samples.length}`,
      );
    }
    if ((n >= k && samples.length < k) || (n < k && samples.length < n)) {
      throw new RangeError(
        `Instantiating sketch with too few samples. Items seen: ${n}, max reservoir size: ${k}, ` +
          `items array length: ${samples.length}`,
      );
    }
    const sk = new ReservoirItemsSketch<T>({ k, resizeFactor: options.resizeFactor, random: options.random });
    sk.data = samples.slice(0, Math.min(n, k));
    sk.itemsSeen = n;
    sk.currItemsAlloc = samples.length;
    return sk;
  }

  /** Returns the maximum number of samples k. */
  getK(): number {
    return this.k;
  }

  /** Returns the number of items presented to the sketch. */
  getN(): number {
    return this.itemsSeen;
  }

  /** Returns the number of samples currently in the sketch, min(k, n). */
  getNumSamples(): number {
    return Math.min(this.k, this.itemsSeen);
  }

  /** Returns true if no items have been presented. */
  isEmpty(): boolean {
    return this.itemsSeen === 0;
  }

  /** Returns the resize factor of this sketch. */
  getResizeFactor(): ResizeFactor {
    return this.rf;
  }

  /**
   * Returns a copy of the samples (empty if the sketch is empty; Java returns null instead).
   */
  getSamples(): T[] {
    return this.data.slice(0, this.getNumSamples());
  }

  /** Iterates over the samples. */
  [Symbol.iterator](): IterableIterator<T> {
    return this.getSamples()[Symbol.iterator]();
  }

  /**
   * Presents an item to the sketch. `null` and `undefined` are ignored, like Java's null.
   * @throws Error if the sketch has already seen 2^48 - 1 items
   */
  update(item: T): void {
    if (this.itemsSeen === RESERVOIR_MAX_ITEMS_SEEN) {
      throw new Error(`Sketch has exceeded capacity for total items seen: ${RESERVOIR_MAX_ITEMS_SEEN}`);
    }
    if (item === null || item === undefined) return;

    if (this.itemsSeen < this.k) {
      // initial phase, take the first k items
      if (this.itemsSeen >= this.currItemsAlloc) this.growReservoir();
      this.data.push(item);
      ++this.itemsSeen;
    } else {
      // steady state where we sample randomly; same draw for acceptance and the replacement slot
      ++this.itemsSeen;
      const randomSlot = nextInt(this.random, this.itemsSeen);
      if (randomSlot < this.k) this.data[randomSlot] = item;
    }
  }

  /** Resets the sketch to its empty state, keeping k. */
  reset(): void {
    this.currItemsAlloc = reservoirAllocSize(this.k, this.rf);
    this.data = [];
    this.itemsSeen = 0;
  }

  /**
   * Estimates the number of stream items satisfying `predicate`, with approximate bounds at
   * 2 standard deviations. Exact while n <= k.
   */
  estimateSubsetSum(predicate: (item: T) => boolean): SampleSubsetSummary {
    const numSamples = this.getNumSamples();
    let trueCount = 0;
    for (let i = 0; i < numSamples; ++i) {
      if (predicate(this.data[i]!)) ++trueCount;
    }
    return reservoirSubsetSum(numSamples, this.itemsSeen, this.k, trueCount);
  }

  /** @internal The weight each sample represents: max(1, n / k). */
  getImplicitSampleWeight(): number {
    return this.itemsSeen < this.k ? 1.0 : (1.0 * this.itemsSeen) / this.k;
  }

  /** @internal Returns the sample at a position. */
  getValueAtPosition(pos: number): T {
    if (this.itemsSeen === 0) throw new RangeError('Requested element from empty reservoir.');
    if (!Number.isInteger(pos) || pos < 0 || pos >= this.getNumSamples()) {
      throw new RangeError(
        `Requested position must be between 0 and ${this.getNumSamples()}, inclusive. Received: ${pos}`,
      );
    }
    return this.data[pos]!;
  }

  /** @internal Overwrites the sample at a position. */
  insertValueAtPosition(value: T, pos: number): void {
    if (!Number.isInteger(pos) || pos < 0 || pos >= this.getNumSamples()) {
      throw new RangeError(
        `Insert position must be between 0 and ${this.getNumSamples()}, inclusive. Received: ${pos}`,
      );
    }
    this.data[pos] = value;
  }

  /** @internal Increments n without presenting items. */
  forceIncrementItemsSeen(inc: number): void {
    this.itemsSeen += inc;
    if (this.itemsSeen > RESERVOIR_MAX_ITEMS_SEEN) {
      throw new Error(
        `Sketch has exceeded capacity for total items seen. Limit: ${RESERVOIR_MAX_ITEMS_SEEN}, found: ${this.itemsSeen}`,
      );
    }
  }

  /**
   * Returns a copy of the sketch (the items themselves are shared, not cloned).
   * @param random - random source of the copy (default: this sketch's)
   */
  copy(random: RandomSource = this.random): ReservoirItemsSketch<T> {
    const sk = new ReservoirItemsSketch<T>({ k: this.k, resizeFactor: this.rf, random });
    sk.currItemsAlloc = this.currItemsAlloc;
    sk.itemsSeen = this.itemsSeen;
    sk.data = this.data.slice();
    return sk;
  }

  /** @internal Copy downsampled to a reservoir of size `maxK` (assumes maxK < k). */
  downsampledCopy(maxK: number, random: RandomSource = this.random): ReservoirItemsSketch<T> {
    const ris = new ReservoirItemsSketch<T>({ k: maxK, resizeFactor: this.rf, random });
    for (const item of this.getSamples()) {
      // Pretending old implicit weights are all 1. Not true in general, but they're all equal so
      // update should work properly as long as we update itemsSeen at the end.
      ris.update(item);
    }
    // need to adjust number seen to get correct new implicit weights
    if (ris.getN() < this.itemsSeen) ris.forceIncrementItemsSeen(this.itemsSeen - ris.getN());
    return ris;
  }

  private growReservoir(): void {
    this.currItemsAlloc = Math.max(
      getAdjustedSize(this.k, this.currItemsAlloc * 2 ** this.rf),
      Math.min(this.k, this.itemsSeen + 1),
    );
  }

  /** Returns the number of bytes {@link serialize} would produce with the given SerDe. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    if (this.itemsSeen === 0) return PRELONGS_EMPTY << 3;
    let size = PRELONGS_FULL << 3;
    const num = this.getNumSamples();
    for (let i = 0; i < num; ++i) size += serde.sizeOfItem(this.data[i]!);
    return size;
  }

  /** Serializes the sketch in the binary format of Java `ReservoirItemsSketch.toByteArray`. */
  serialize(serde: SerDe<T>): Uint8Array {
    const w = new ByteWriter(16 + this.getNumSamples() * 8);
    this.writeTo(w, serde);
    return w.toBytes();
  }

  /** @internal Writes the serialized image to `w`. */
  writeTo(w: ByteWriter, serde: SerDe<T>): void {
    writeReservoirPreamble(w, this.k, this.itemsSeen, this.rf);
    if (this.itemsSeen > 0) serde.serialize(w, this.getSamples());
  }

  /**
   * Deserializes a sketch produced by Java `ReservoirItemsSketch.toByteArray` (or this library).
   * @param options - the item SerDe (and the random source for later operations)
   * @throws SketchFormatError if the bytes are malformed or truncated
   * @throws TypeError if the options or their serde are missing
   */
  static deserialize<T>(
    bytes: Uint8Array,
    options: ReservoirItemsDeserializeOptions<T>,
  ): ReservoirItemsSketch<T> {
    const serde = requireSerde(options);
    return ReservoirItemsSketch.readFrom(new ByteReader(bytes), serde, options.random ?? defaultRandom);
  }

  /** @internal Reads a serialized image starting at the reader's position. */
  static readFrom<T>(rd: ByteReader, serde: SerDe<T>, random: RandomSource): ReservoirItemsSketch<T> {
    const pre = readReservoirPreamble(rd);
    const sk = new ReservoirItemsSketch<T>({ k: pre.k, resizeFactor: pre.rf, random });
    if (pre.isEmpty) return sk;
    const itemsToRead = Math.min(pre.k, pre.n);
    const items = serde.deserialize(rd, itemsToRead);
    if (items.length !== itemsToRead)
      throw new SketchFormatError('SerDe returned an unexpected number of items');
    sk.data = items;
    sk.itemsSeen = pre.n;
    sk.currItemsAlloc = reservoirAllocSize(pre.k, pre.rf, pre.n);
    return sk;
  }

  /** Returns a human-readable summary of the sketch (like Java `toString()`). */
  toString(): string {
    return (
      '\n### ReservoirItemsSketch SUMMARY: \n' +
      `   k            : ${this.k}\n` +
      `   n            : ${this.itemsSeen}\n` +
      `   Current size : ${this.currItemsAlloc}\n` +
      `   Resize factor: ${resizeFactorName(this.rf)}\n` +
      '### END SKETCH SUMMARY\n'
    );
  }
}
