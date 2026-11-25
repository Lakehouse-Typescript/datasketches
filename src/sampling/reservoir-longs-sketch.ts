/*
 * Uniform reservoir sampling of 64-bit integers.
 * Ported from Java org.apache.datasketches.sampling.ReservoirLongsSketch (Java-only family).
 */

import { checkOptions } from '../common/options';
import { ByteReader, ByteWriter } from '../common/byte-io';
import { defaultRandom, type RandomSource } from '../common/random';
import type { ResizeFactor } from '../common/resize-factor';
import {
  RESERVOIR_MAX_ITEMS_SEEN,
  RESERVOIR_MAX_K,
  readReservoirPreamble,
  reservoirAllocSize,
  reservoirSubsetSum,
  resizeFactorName,
  writeReservoirPreamble,
  type ReservoirDeserializeOptions,
  type ReservoirSketchOptions,
} from './reservoir-items-sketch';
import {
  checkIntRange,
  checkResizeFactor,
  getAdjustedSize,
  nextInt,
  type SampleSubsetSummary,
} from './sampling-util';

/** @internal Converts a bigint or safe-integer number to a signed 64-bit bigint. */
export function toInt64(item: bigint | number): bigint {
  if (typeof item === 'bigint') return BigInt.asIntN(64, item);
  if (typeof item === 'number' && Number.isSafeInteger(item)) return BigInt(item);
  throw new TypeError(`expected a bigint or a safe integer number, got ${String(item)}`);
}

/**
 * Reservoir sampling sketch of signed 64-bit integers: a uniform random sample of at most k values
 * from a stream (Vitter's Algorithm R). Values are returned as `bigint`.
 *
 * Binary compatible with Java `ReservoirLongsSketch` (serialization versions 1 and 2).
 */
export class ReservoirLongsSketch {
  private readonly k: number;
  private currItemsAlloc: number;
  private itemsSeen = 0;
  private readonly rf: ResizeFactor;
  private data: BigInt64Array;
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
    this.data = new BigInt64Array(this.currItemsAlloc);
  }

  /**
   * Creates a sketch from a predetermined set of samples, as if `n` items had been presented to
   * a reservoir of size `k` (Java package-private `getInstance(data, itemsSeen, rf, k)`).
   * @throws RangeError if the samples are inconsistent with n and k
   */
  static fromSamples(
    samples: ArrayLike<bigint | number>,
    n: number,
    k: number,
    options: { resizeFactor?: ResizeFactor; random?: RandomSource } = {},
  ): ReservoirLongsSketch {
    checkIntRange('k', k, 2, RESERVOIR_MAX_K);
    checkIntRange('n', n, 0, RESERVOIR_MAX_ITEMS_SEEN);
    if (k < samples.length) {
      throw new RangeError(
        `Instantiating sketch with max size less than array length: ${k} max size, array of length ${samples.length}`,
      );
    }
    if (n >= k ? samples.length < k : samples.length < n) {
      throw new RangeError(
        `Instantiating sketch with too few samples. Items seen: ${n}, max reservoir size: ${k}, ` +
          `items array length: ${samples.length}`,
      );
    }
    const sk = new ReservoirLongsSketch({ k, resizeFactor: options.resizeFactor, random: options.random });
    const data = new BigInt64Array(samples.length);
    for (let i = 0; i < samples.length; ++i) data[i] = toInt64(samples[i]!);
    sk.data = data;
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

  /** Returns a copy of the samples (empty if the sketch is empty; Java returns null instead). */
  getSamples(): BigInt64Array {
    return this.data.slice(0, this.getNumSamples());
  }

  /** Iterates over the samples. */
  [Symbol.iterator](): IterableIterator<bigint> {
    return this.getSamples()[Symbol.iterator]();
  }

  /**
   * Presents a value to the sketch.
   * @param item - a bigint (taken modulo 2^64 as a signed value) or a safe-integer number
   * @throws TypeError for non-integral numbers; Error if the sketch has seen 2^48 - 1 items
   */
  update(item: bigint | number): void {
    if (this.itemsSeen === RESERVOIR_MAX_ITEMS_SEEN) {
      throw new Error(`Sketch has exceeded capacity for total items seen: ${RESERVOIR_MAX_ITEMS_SEEN}`);
    }
    const v = toInt64(item);
    if (this.itemsSeen < this.k) {
      // initial phase, take the first k items
      if (this.itemsSeen >= this.currItemsAlloc) this.growReservoir();
      this.data[this.itemsSeen] = v;
      ++this.itemsSeen;
    } else {
      // steady state where we sample randomly; same draw for acceptance and the replacement slot
      ++this.itemsSeen;
      const randomSlot = nextInt(this.random, this.itemsSeen);
      if (randomSlot < this.k) this.data[randomSlot] = v;
    }
  }

  /** Resets the sketch to its empty state, keeping k. */
  reset(): void {
    this.currItemsAlloc = reservoirAllocSize(this.k, this.rf);
    this.data = new BigInt64Array(this.currItemsAlloc);
    this.itemsSeen = 0;
  }

  /**
   * Estimates the number of stream items satisfying `predicate`, with approximate bounds at
   * 2 standard deviations. Exact while n <= k.
   */
  estimateSubsetSum(predicate: (item: bigint) => boolean): SampleSubsetSummary {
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
  getValueAtPosition(pos: number): bigint {
    if (this.itemsSeen === 0) throw new RangeError('Requested element from empty reservoir.');
    if (!Number.isInteger(pos) || pos < 0 || pos >= this.getNumSamples()) {
      throw new RangeError(
        `Requested position must be between 0 and ${this.getNumSamples() - 1}, inclusive. Received: ${pos}`,
      );
    }
    return this.data[pos]!;
  }

  /** @internal Overwrites the sample at a position. */
  insertValueAtPosition(value: bigint, pos: number): void {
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
   * Returns a copy of the sketch.
   * @param random - random source of the copy (default: this sketch's)
   */
  copy(random: RandomSource = this.random): ReservoirLongsSketch {
    const sk = new ReservoirLongsSketch({ k: this.k, resizeFactor: this.rf, random });
    sk.currItemsAlloc = this.currItemsAlloc;
    sk.itemsSeen = this.itemsSeen;
    sk.data = this.data.slice(0, Math.max(this.currItemsAlloc, this.getNumSamples()));
    return sk;
  }

  /** @internal Copy downsampled to a reservoir of size `maxK` (assumes maxK < k). */
  downsampledCopy(maxK: number, random: RandomSource = this.random): ReservoirLongsSketch {
    const rls = new ReservoirLongsSketch({ k: maxK, resizeFactor: this.rf, random });
    for (const v of this.getSamples()) rls.update(v);
    if (rls.getN() < this.itemsSeen) rls.forceIncrementItemsSeen(this.itemsSeen - rls.getN());
    return rls;
  }

  private growReservoir(): void {
    this.currItemsAlloc = Math.max(
      getAdjustedSize(this.k, this.currItemsAlloc * 2 ** this.rf),
      Math.min(this.k, this.itemsSeen + 1),
    );
    const d = new BigInt64Array(this.currItemsAlloc);
    d.set(this.data.subarray(0, Math.min(this.data.length, this.currItemsAlloc)));
    this.data = d;
  }

  /** Returns the number of bytes {@link serialize} produces. */
  getSerializedSizeBytes(): number {
    return this.itemsSeen === 0 ? 8 : 16 + this.getNumSamples() * 8;
  }

  /** Serializes the sketch in the binary format of Java `ReservoirLongsSketch.toByteArray`. */
  serialize(): Uint8Array {
    const w = new ByteWriter(16 + this.getNumSamples() * 8);
    this.writeTo(w);
    return w.toBytes();
  }

  /** @internal Writes the serialized image to `w`. */
  writeTo(w: ByteWriter): void {
    writeReservoirPreamble(w, this.k, this.itemsSeen, this.rf);
    const num = this.getNumSamples();
    for (let i = 0; i < num; ++i) w.i64(this.data[i]!);
  }

  /**
   * Deserializes a sketch produced by Java `ReservoirLongsSketch.toByteArray` (or this library).
   * @throws SketchFormatError if the bytes are malformed or truncated
   */
  static deserialize(bytes: Uint8Array, options: ReservoirDeserializeOptions = {}): ReservoirLongsSketch {
    checkOptions(options, 'ReservoirLongsSketch.deserialize');
    return ReservoirLongsSketch.readFrom(new ByteReader(bytes), options.random ?? defaultRandom);
  }

  /** @internal Reads a serialized image starting at the reader's position. */
  static readFrom(rd: ByteReader, random: RandomSource): ReservoirLongsSketch {
    const pre = readReservoirPreamble(rd);
    const sk = new ReservoirLongsSketch({ k: pre.k, resizeFactor: pre.rf, random });
    if (pre.isEmpty) return sk;
    const num = Math.min(pre.k, pre.n);
    rd.need(num * 8, 'reservoir samples');
    const allocated = reservoirAllocSize(pre.k, pre.rf, pre.n);
    const data = new BigInt64Array(Math.max(allocated, num));
    for (let i = 0; i < num; ++i) data[i] = rd.i64();
    sk.data = data;
    sk.itemsSeen = pre.n;
    sk.currItemsAlloc = allocated;
    return sk;
  }

  /** Returns a human-readable summary of the sketch (like Java `toString()`). */
  toString(): string {
    return (
      '\n### ReservoirLongsSketch SUMMARY: \n' +
      `   k            : ${this.k}\n` +
      `   n            : ${this.itemsSeen}\n` +
      `   Current size : ${this.currItemsAlloc}\n` +
      `   Resize factor: ${resizeFactorName(this.rf)}\n` +
      '### END SKETCH SUMMARY\n'
    );
  }
}
