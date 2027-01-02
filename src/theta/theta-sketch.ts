/*
 * Theta sketches: the abstract base, the update sketch and the compact sketch.
 * Port of datasketches-cpp theta/include/theta_sketch.hpp, theta_sketch_impl.hpp and
 * compact_theta_sketch_parser*.hpp (Java theta/UpdatableThetaSketch, CompactThetaSketch).
 */

import { checkOptions } from '../common/options';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { clz64 } from '../common/bits';
import type { SketchInput } from '../common/hash';
import { forEachInt64, type Int64Batch, type Int64BatchOptions } from '../common/int64-batch';
import { computeSeedHash } from '../common/murmur3';
import type { ResizeFactor } from '../common/resize-factor';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import { BinomialBounds } from './binomial-bounds';
import { packDeltas, unpackDeltas, wholeBytesToHoldBits } from './bit-packing';
import { formatDouble } from '../common/format';
import { RAW_ENTRIES, type RawThetaEntries, type ThetaSetOpInput } from './raw-entries';
import {
  DEFAULT_LG_K,
  DEFAULT_RESIZE_FACTOR,
  MAX_THETA,
  MIN_LG_ARR,
  checkLgK,
  checkResizeFactor,
  checkSamplingProbability,
  startingSubMultiple,
  startingThetaFromP,
} from './theta-constants';
import { checkEntries, collectEntries, isAscending, sortEntries } from './theta-entries';
import { ThetaHashTable, getCapacity } from './theta-hash-table';
import { collectSortedKeys, kthSmallest } from './theta-sort';
import { HI, LO, toBigInt, wordsOf } from './theta-words';

const MAX_THETA_DOUBLE = 9223372036854775808; // static_cast<double>(LLONG_MAX) == 2^63

const UNCOMPRESSED_SERIAL_VERSION = 3;
const COMPRESSED_SERIAL_VERSION = 4;
const SKETCH_TYPE = 3;

// flag bits
const FLAG_IS_READ_ONLY = 1 << 1;
const FLAG_IS_EMPTY = 1 << 2;
const FLAG_IS_COMPACT = 1 << 3;
const FLAG_IS_ORDERED = 1 << 4;
const FLAG_IS_SINGLE_ITEM = 1 << 5;

// Empty images (same rules as Java EmptyCompactSketch): the MASK selects which bits of the first
// 8 bytes are examined, the TEST gives their required values. The ordered flag and the seed hash
// are ignored; the legacy form has 3 preamble longs and must carry the expected seed hash.
const EMPTY_SKETCH_MASK = 0x0000efffffffffffn;
const EMPTY_SKETCH_TEST = 0x00000e0000030301n;
const EMPTY_SKETCH_TEST_LEGACY = 0x00000e0000030303n;

const LITTLE_ENDIAN = LO === 0;

function checkNumStdDevs(numStdDevs: number): void {
  if (numStdDevs !== 1 && numStdDevs !== 2 && numStdDevs !== 3) {
    throw new RangeError(`numStdDevs must be 1, 2 or 3, got ${numStdDevs}`);
  }
}

/**
 * Base class of Theta sketches: a generalization of the K Minimum Values (KMV) sketch that
 * estimates the number of distinct items in a stream and supports set operations.
 * Retained hashes are 63-bit values below theta, exposed as bigints.
 */
export abstract class ThetaSketch implements Iterable<bigint>, ThetaSetOpInput<never> {
  /** True if this sketch represents an empty set (not the same as having no retained entries). */
  abstract isEmpty(): boolean;

  /** Theta as a positive integer between 0 and 2^63 - 1. */
  abstract getTheta64(): bigint;

  /** Number of retained entries (hashes). */
  abstract getNumRetained(): number;

  /** 16-bit hash of the seed that was used to hash the input. */
  abstract getSeedHash(): number;

  /** True if retained entries are in ascending order. */
  abstract isOrdered(): boolean;

  /** @internal */
  abstract [RAW_ENTRIES](): RawThetaEntries<never>;

  /** True if the sketch is in estimation mode (as opposed to exact mode). */
  isEstimationMode(): boolean {
    return this.getTheta64() < MAX_THETA && !this.isEmpty();
  }

  /** Theta as a fraction from 0 to 1 (the effective sampling rate). */
  getTheta(): number {
    return Number(this.getTheta64()) / MAX_THETA_DOUBLE;
  }

  /** Estimate of the number of distinct items in the input stream. */
  getEstimate(): number {
    return this.getNumRetained() / this.getTheta();
  }

  /**
   * Approximate lower error bound given a number of standard deviations.
   * @param numStdDevs 1, 2 or 3, corresponding to approximately 68%, 95% and 99.7% confidence
   * @throws RangeError if numStdDevs is not 1, 2 or 3
   */
  getLowerBound(numStdDevs: number): number {
    checkNumStdDevs(numStdDevs);
    if (!this.isEstimationMode()) return this.getNumRetained();
    return BinomialBounds.getLowerBound(this.getNumRetained(), this.getTheta(), numStdDevs);
  }

  /**
   * Approximate upper error bound given a number of standard deviations.
   * @param numStdDevs 1, 2 or 3, corresponding to approximately 68%, 95% and 99.7% confidence
   * @throws RangeError if numStdDevs is not 1, 2 or 3
   */
  getUpperBound(numStdDevs: number): number {
    checkNumStdDevs(numStdDevs);
    if (!this.isEstimationMode()) return this.getNumRetained();
    return BinomialBounds.getUpperBound(this.getNumRetained(), this.getTheta(), numStdDevs);
  }

  /** Iterates over the retained hashes (in ascending order if the sketch is ordered). */
  *[Symbol.iterator](): IterableIterator<bigint> {
    const { keys } = this[RAW_ENTRIES]();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k !== 0n) yield k;
    }
  }

  /**
   * Human-readable summary of the sketch, in the same format as the C++ library.
   * @param printItems if true, also list the retained hashes
   */
  toString(printItems = false): string {
    let s = '### Theta sketch summary:\n';
    s += `   num retained entries : ${this.getNumRetained()}\n`;
    s += `   seed hash            : ${this.getSeedHash()}\n`;
    s += `   empty?               : ${this.isEmpty()}\n`;
    s += `   ordered?             : ${this.isOrdered()}\n`;
    s += `   estimation mode?     : ${this.isEstimationMode()}\n`;
    s += `   theta (fraction)     : ${formatDouble(this.getTheta())}\n`;
    s += `   theta (raw 64-bit)   : ${this.getTheta64()}\n`;
    s += `   estimate             : ${formatDouble(this.getEstimate())}\n`;
    s += `   lower bound 95% conf : ${formatDouble(this.getLowerBound(2))}\n`;
    s += `   upper bound 95% conf : ${formatDouble(this.getUpperBound(2))}\n`;
    s += this.printSpecifics();
    s += '### End sketch summary\n';
    if (printItems) {
      s += '### Retained entries\n';
      for (const hash of this) s += `${hash}\n`;
      s += '### End retained entries\n';
    }
    return s;
  }

  /** @internal */
  protected printSpecifics(): string {
    return '';
  }
}

/** Options of {@link CompactThetaSketch.deserialize}. */
export interface ThetaDeserializeOptions {
  /** The seed the sketch was built with. Default {@link DEFAULT_SEED}. */
  seed?: Seed;
}

/** Options of {@link UpdateThetaSketch}. */
export interface UpdateThetaSketchOptions {
  /** log2 of the nominal number of entries K, from 4 to 26 (default 12, i.e. K = 4096). */
  lgK?: number;
  /** Growth factor of the internal hash table (default {@link ResizeFactor.X8}). */
  resizeFactor?: ResizeFactor;
  /**
   * Initial sampling probability (initial theta), 0 < p <= 1 (default 1). It is stored as a
   * 32-bit float, like in the reference implementations.
   */
  p?: number;
  /** Hash seed (default 9001). Sketches built with different seeds cannot be combined. */
  seed?: Seed;
}

/**
 * Theta sketch that is built from input data via the update methods.
 * Convert it to a {@link CompactThetaSketch} with {@link UpdateThetaSketch.compact} to serialize it.
 *
 * @example
 * ```ts
 * const sketch = new UpdateThetaSketch({ lgK: 12 });
 * for (let i = 0; i < 10000; i++) sketch.update(i);
 * sketch.getEstimate(); // ~10000
 * const bytes = sketch.compact().serialize();
 * ```
 */
export class UpdateThetaSketch extends ThetaSketch {
  private readonly table: ThetaHashTable;
  private readonly seedHash: number;

  /**
   * @throws RangeError for invalid options
   */
  constructor(options: UpdateThetaSketchOptions = {}) {
    super();
    const lgK = checkLgK(options.lgK ?? DEFAULT_LG_K);
    const rf = checkResizeFactor(options.resizeFactor ?? DEFAULT_RESIZE_FACTOR);
    const p = checkSamplingProbability(options.p ?? 1);
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.seedHash = computeSeedHash(seed);
    const lgCurSize = startingSubMultiple(lgK + 1, MIN_LG_ARR, rf);
    this.table = new ThetaHashTable(lgCurSize, lgK, rf, p, startingThetaFromP(p), seed, false);
  }

  /**
   * Updates the sketch with a value. Safe integers and bigints are hashed as 64-bit integers,
   * other numbers as doubles, strings as UTF-8 and typed arrays as raw bytes. Empty strings and
   * empty arrays are ignored.
   */
  update(value: SketchInput): void {
    const t = this.table;
    if (t.hashAndScreen(value)) this.insertHash();
  }

  /**
   * Updates once per valid 64-bit integer in a typed array or Arrow vector.
   * Matches scalar bigint updates, including the full uint64 range.
   * Use `update(view)` to hash a typed array as one binary key.
   */
  updateInt64s(values: Int64Batch, options?: Int64BatchOptions): void {
    const t = this.table;
    forEachInt64(values, options, (hi, lo) => {
      if (t.hashAndScreenWord64(hi, lo)) this.insertHash();
    });
  }

  /**
   * Updates the sketch with a number hashed as a double, even if it is integral
   * (C++ `update(double)`, Java `update(double)`). -0.0 and NaN are canonicalized.
   */
  updateDouble(value: number): void {
    const t = this.table;
    if (t.hashAndScreenDouble(value)) this.insertHash();
  }

  private insertHash(): void {
    const t = this.table;
    const hi = t.hashHi;
    const lo = t.hashLo;
    const slot = t.find(hi, lo);
    if (slot < 0) t.insert(~slot, hi, lo);
  }

  /** True if no (non-empty) value was ever presented to the sketch. */
  isEmpty(): boolean {
    return this.table.isEmpty;
  }

  /** An update sketch is ordered only if it retains at most one entry. */
  isOrdered(): boolean {
    return this.table.numEntries <= 1;
  }

  /** 16-bit hash of the seed the sketch was configured with. */
  getSeedHash(): number {
    return this.seedHash;
  }

  /** Theta as an integer between 0 and 2^63 - 1 (2^63 - 1 while the sketch is empty, even if p < 1). */
  getTheta64(): bigint {
    return this.isEmpty() ? MAX_THETA : this.table.theta;
  }

  /** Number of retained entries; between rebuilds this can exceed the nominal size K. */
  getNumRetained(): number {
    return this.table.numEntries;
  }

  /** Configured log2 of the nominal number of entries. */
  getLgK(): number {
    return this.table.lgNomSize;
  }

  /** Configured resize factor of the internal hash table. */
  getResizeFactor(): ResizeFactor {
    return this.table.rf;
  }

  /** Removes retained entries in excess of the nominal size K (if any). */
  trim(): void {
    this.table.trim();
  }

  /** Resets the sketch to the initial empty state. */
  reset(): void {
    this.table.reset();
  }

  /**
   * Converts this sketch to a compact sketch. This does not modify the update sketch.
   * @param ordered produce an ordered sketch (default true)
   * @param trim reduce the result to at most K entries (default false). An update sketch
   *   retains more than K entries between rebuilds; those extra entries improve the estimate,
   *   so trimming is lossy and only useful if a bounded result size matters more than accuracy.
   */
  compact(ordered = true, trim = false): CompactThetaSketch {
    if (!trim) return CompactThetaSketch.fromSketch(this, ordered);
    if (this.isEmpty()) {
      return CompactThetaSketch.fromParts(
        true,
        true,
        this.seedHash,
        this.getTheta64(),
        new BigUint64Array(0),
      );
    }
    const t = this.table;
    let buf = collectEntries<never>(t.words, null, null, undefined, t.numEntries);
    let theta = this.getTheta64();
    const nominalSize = 2 ** t.lgNomSize;
    if (buf.count > nominalSize) {
      const k = kthSmallest(buf.words, buf.count, nominalSize);
      theta = toBigInt(buf.words[2 * k + HI]!, buf.words[2 * k + LO]!);
      buf = collectEntries<never>(t.words, null, theta, undefined, nominalSize);
    }
    if (ordered) sortEntries(buf.keys, null);
    return CompactThetaSketch.fromParts(false, ordered, this.seedHash, theta, buf.keys);
  }

  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<never> {
    return { keys: this.table.keys, words: this.table.words, summaries: null };
  }

  /** @internal */
  protected override printSpecifics(): string {
    const t = this.table;
    return (
      `   lg nominal size      : ${t.lgNomSize}\n` +
      `   lg current size      : ${t.lgCurSize}\n` +
      `   resize factor        : ${1 << t.rf}\n`
    );
  }
}

/**
 * Immutable, serializable form of the Theta sketch. Instances are obtained by compacting an
 * {@link UpdateThetaSketch}, as results of set operations, or by deserialization.
 */
export class CompactThetaSketch extends ThetaSketch {
  private readonly empty: boolean;
  private readonly ordered: boolean;
  private readonly seedHash: number;
  private readonly theta: bigint;
  private readonly entries: BigUint64Array;
  private readonly entryWords: Uint32Array;

  /**
   * Creates a compact sketch from its parts. Normally obtained through
   * {@link UpdateThetaSketch.compact}, set operations or {@link CompactThetaSketch.deserialize}.
   * @internal
   */
  static fromParts(
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    entries: BigUint64Array,
  ): CompactThetaSketch {
    return new CompactThetaSketch(isEmpty, isOrdered, seedHash, theta, entries);
  }

  private constructor(
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    entries: BigUint64Array,
  ) {
    super();
    this.empty = isEmpty;
    this.ordered = isOrdered || entries.length <= 1;
    this.seedHash = seedHash;
    this.theta = theta;
    this.entries = entries;
    this.entryWords = wordsOf(entries);
  }

  /**
   * Creates a compact copy of any Theta sketch (C++ conversion constructor).
   * @param sketch the sketch to copy
   * @param ordered if true the result is ordered (default true)
   */
  static fromSketch(sketch: ThetaSketch, ordered = true): CompactThetaSketch {
    const isEmpty = sketch.isEmpty();
    let keys: BigUint64Array = new BigUint64Array(0);
    if (!isEmpty) {
      const { words } = sketch[RAW_ENTRIES]();
      const sorted = ordered && !sketch.isOrdered() ? collectSortedKeys(words) : null;
      if (sorted !== null) {
        keys = sorted;
      } else {
        keys = collectEntries<never>(words, null, null, undefined, sketch.getNumRetained()).keys;
        if (ordered && !sketch.isOrdered()) sortEntries(keys, null);
      }
    }
    return new CompactThetaSketch(
      isEmpty,
      sketch.isOrdered() || ordered,
      sketch.getSeedHash(),
      sketch.getTheta64(),
      keys,
    );
  }

  /** True if this sketch represents an empty set. */
  isEmpty(): boolean {
    return this.empty;
  }

  /** True if retained entries are in ascending order. */
  isOrdered(): boolean {
    return this.ordered;
  }

  /** Theta as an integer between 0 and 2^63 - 1. */
  getTheta64(): bigint {
    return this.theta;
  }

  /** Number of retained entries. */
  getNumRetained(): number {
    return this.entries.length;
  }

  /** Seed hash of the sketch (0 for an empty sketch, which carries no hashes). */
  getSeedHash(): number {
    return this.empty ? 0 : this.seedHash;
  }

  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<never> {
    return { keys: this.entries, words: this.entryWords, summaries: null };
  }

  /**
   * Maximum serialized size in bytes (uncompressed) of a sketch with the given lgK.
   * @param lgK log2 of the nominal number of entries
   */
  static getMaxSerializedSizeBytes(lgK: number): number {
    checkLgK(lgK);
    return 8 * (3 + getCapacity(lgK + 1, lgK));
  }

  /**
   * Size in bytes required to serialize the current state of the sketch.
   * @param compressed if true, the size of {@link serializeCompressed} output (expensive to compute)
   */
  getSerializedSizeBytes(compressed = false): number {
    if (compressed && this.isSuitableForCompression()) {
      return this.getCompressedSerializedSizeBytes(this.computeEntryBits(), this.getNumEntriesBytes());
    }
    return 8 * this.getPreambleLongs(false) + 8 * this.entries.length;
  }

  private getPreambleLongs(compressed: boolean): number {
    if (compressed) return this.isEstimationMode() ? 2 : 1;
    return this.isEstimationMode() ? 3 : this.isEmpty() || this.entries.length === 1 ? 1 : 2;
  }

  // one entry in exact mode: the same condition Java uses to set its SingleItem flag
  private isSingleItem(): boolean {
    return this.entries.length === 1 && !this.isEstimationMode();
  }

  private isSuitableForCompression(): boolean {
    const n = this.entries.length;
    if (!this.isOrdered() || n === 0 || (n === 1 && !this.isEstimationMode())) return false;
    return true;
  }

  // store num_entries as whole bytes since whole-byte blocks will follow (most probably)
  private getNumEntriesBytes(): number {
    return wholeBytesToHoldBits(32 - Math.clz32(this.entries.length));
  }

  private getCompressedSerializedSizeBytes(entryBits: number, numEntriesBytes: number): number {
    const compressedBits = entryBits * this.entries.length;
    return 8 * this.getPreambleLongs(true) + numEntriesBytes + wholeBytesToHoldBits(compressedBits);
  }

  // compression is based on leading zeros in deltas between ordered hash values
  private computeEntryBits(): number {
    const w = this.entryWords;
    const n = this.entries.length;
    let prevHi = 0;
    let prevLo = 0;
    let oredHi = 0;
    let oredLo = 0;
    for (let i = 0; i < n; i++) {
      const lo = w[2 * i + LO]!;
      const hi = w[2 * i + HI]!;
      const dLo = (lo - prevLo) >>> 0;
      const dHi = (hi - prevHi - (lo < prevLo ? 1 : 0)) >>> 0;
      oredHi |= dHi;
      oredLo |= dLo;
      prevHi = hi;
      prevLo = lo;
    }
    return 64 - clz64(oredHi >>> 0, oredLo >>> 0);
  }

  /**
   * Serializes the sketch in the uncompressed format (serial version 3), byte-identical to the
   * C++ and Java libraries.
   */
  serialize(): Uint8Array {
    const n = this.entries.length;
    const preambleLongs = this.getPreambleLongs(false);
    const w = new ByteWriter(8 * preambleLongs + 8 * n);
    w.u8(preambleLongs).u8(UNCOMPRESSED_SERIAL_VERSION).u8(SKETCH_TYPE).u16(0);
    const flags =
      FLAG_IS_COMPACT |
      FLAG_IS_READ_ONLY |
      (this.isEmpty() ? FLAG_IS_EMPTY : 0) |
      (this.isOrdered() ? FLAG_IS_ORDERED : 0) |
      (this.isSingleItem() ? FLAG_IS_SINGLE_ITEM : 0);
    w.u8(flags).u16(this.getSeedHash());
    if (preambleLongs > 1) w.u32(n).u32(0);
    if (this.isEstimationMode()) w.u64(this.theta);
    if (n > 0) writeEntries(w, this.entries);
    return w.toBytes();
  }

  /**
   * Serializes the sketch in the compressed format (serial version 4, C++ `serialize_compressed`).
   * Compression applies to ordered sketches except empty and single item ones; for those this is
   * equivalent to {@link serialize}.
   */
  serializeCompressed(): Uint8Array {
    if (!this.isSuitableForCompression()) return this.serialize();
    const entryBits = this.computeEntryBits();
    const numEntriesBytes = this.getNumEntriesBytes();
    const size = this.getCompressedSerializedSizeBytes(entryBits, numEntriesBytes);
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    out[0] = this.getPreambleLongs(true);
    out[1] = COMPRESSED_SERIAL_VERSION;
    out[2] = SKETCH_TYPE;
    out[3] = entryBits;
    out[4] = numEntriesBytes;
    out[5] = FLAG_IS_COMPACT | FLAG_IS_READ_ONLY | FLAG_IS_ORDERED;
    view.setUint16(6, this.getSeedHash(), true);
    let pos = 8;
    if (this.isEstimationMode()) {
      view.setBigUint64(pos, this.theta, true);
      pos += 8;
    }
    let numEntries = this.entries.length;
    for (let i = 0; i < numEntriesBytes; i++) {
      out[pos++] = numEntries & 0xff;
      numEntries >>>= 8;
    }
    packDeltas(this.entryWords, this.entries.length, entryBits, out, pos);
    return out;
  }

  /**
   * Deserializes a compact sketch serialized by this library or by the C++, Java or Python
   * libraries. Supports serial versions 1 to 4.
   * @param bytes serialized sketch
   * @param options the seed that was used to hash the input (default 9001)
   * @throws SketchFormatError if the bytes are truncated or malformed, or the seed hash does not match
   */
  static deserialize(bytes: Uint8Array, options: ThetaDeserializeOptions = {}): CompactThetaSketch {
    checkOptions(options, 'CompactThetaSketch.deserialize');
    const expectedSeedHash = computeSeedHash(normalizeSeed(options.seed ?? DEFAULT_SEED));
    const r = new ByteReader(bytes);
    const size = bytes.length;
    checkMemorySize(size, 8);
    const preambleLongs = bytes[0]!;
    const serialVersion = bytes[1]!;
    const type = bytes[2]!;
    if (type !== SKETCH_TYPE) {
      throw new SketchFormatError(`sketch type mismatch: expected ${SKETCH_TYPE}, actual ${type}`);
    }
    const seedHash = r.seek(6).u16();
    switch (serialVersion) {
      case 4: {
        // version 4 sketches are ordered and always have entries (single item in exact mode is v3)
        checkSeedHash(seedHash, expectedSeedHash);
        const hasTheta = preambleLongs > 1;
        let theta = MAX_THETA;
        if (hasTheta) {
          checkMemorySize(size, 16);
          theta = r.seek(8).u64();
        }
        const numEntriesBytes = bytes[4]!;
        if (numEntriesBytes === 0 || numEntriesBytes > 4) {
          throw new SketchFormatError(`num entries bytes must be in [1, 4], actual ${numEntriesBytes}`);
        }
        let dataOffset = hasTheta ? 16 : 8;
        checkMemorySize(size, dataOffset + numEntriesBytes);
        let numEntries = 0;
        for (let i = 0; i < numEntriesBytes; i++) numEntries += bytes[dataOffset + i]! * 2 ** (8 * i);
        dataOffset += numEntriesBytes;
        const entryBits = bytes[3]!;
        // deltas between ordered hashes below 2^63 need 1 to 63 bits
        if (entryBits === 0 || entryBits > 63) {
          throw new SketchFormatError(`entry bits must be in [1, 63], actual ${entryBits}`);
        }
        checkMemorySize(size, dataOffset + wholeBytesToHoldBits(entryBits * numEntries));
        const entries = new BigUint64Array(numEntries);
        unpackDeltas(bytes, dataOffset, numEntries, entryBits, wordsOf(entries));
        // deltas of 0 or overflows would break the order
        checkEntries(wordsOf(entries), numEntries, theta, true);
        return new CompactThetaSketch(false, true, seedHash, theta, entries);
      }
      case 3: {
        let theta = MAX_THETA;
        const flags = bytes[5]!;
        if ((flags & FLAG_IS_EMPTY) !== 0) {
          checkEmptyV3(r.seek(0).u64(), expectedSeedHash);
          if (preambleLongs === 3) {
            checkMemorySize(size, 24);
            if (r.seek(8).u32() !== 0) throw new SketchFormatError('legacy empty compact sketch has entries');
          }
          return new CompactThetaSketch(true, true, seedHash, theta, new BigUint64Array(0));
        }
        checkSeedHash(seedHash, expectedSeedHash);
        const hasTheta = preambleLongs > 2;
        if (hasTheta) {
          checkMemorySize(size, 24);
          theta = r.seek(16).u64();
        }
        if (preambleLongs === 1) {
          checkMemorySize(size, 16);
          return validated(false, true, seedHash, theta, readEntries(r.seek(8), 1));
        }
        const entriesStart = hasTheta ? 3 : 2;
        checkMemorySize(size, entriesStart * 8);
        const numEntries = r.seek(8).u32();
        checkMemorySize(size, (entriesStart + numEntries) * 8);
        const isOrdered = (flags & FLAG_IS_ORDERED) !== 0;
        const entries = readEntries(r.seek(entriesStart * 8), numEntries);
        return validated(false, isOrdered, seedHash, theta, entries);
      }
      case 1: {
        checkMemorySize(size, 24);
        const numEntries = r.seek(8).u32();
        const theta = r.seek(16).u64();
        const isEmpty = numEntries === 0 && theta === MAX_THETA;
        if (isEmpty)
          return new CompactThetaSketch(true, true, expectedSeedHash, theta, new BigUint64Array(0));
        checkMemorySize(size, (3 + numEntries) * 8);
        // legacy images have no ordered flag (very old writers may not have sorted)
        return legacy(expectedSeedHash, theta, readEntries(r.seek(24), numEntries));
      }
      case 2: {
        checkSeedHash(seedHash, expectedSeedHash);
        if (preambleLongs === 1) {
          return new CompactThetaSketch(true, true, seedHash, MAX_THETA, new BigUint64Array(0));
        } else if (preambleLongs === 2) {
          checkMemorySize(size, 16);
          const numEntries = r.seek(8).u32();
          if (numEntries === 0) {
            return new CompactThetaSketch(true, true, seedHash, MAX_THETA, new BigUint64Array(0));
          }
          checkMemorySize(size, (2 + numEntries) * 8);
          return legacy(seedHash, MAX_THETA, readEntries(r.seek(16), numEntries));
        } else if (preambleLongs === 3) {
          checkMemorySize(size, 24);
          const numEntries = r.seek(8).u32();
          const theta = r.seek(16).u64();
          const isEmpty = numEntries === 0 && theta === MAX_THETA;
          if (isEmpty) return new CompactThetaSketch(true, true, seedHash, theta, new BigUint64Array(0));
          checkMemorySize(size, (3 + numEntries) * 8);
          return legacy(seedHash, theta, readEntries(r.seek(24), numEntries));
        }
        throw new SketchFormatError(`${preambleLongs} longs of preamble, but expected 1, 2, or 3`);
      }
      default:
        throw new SketchFormatError(`unsupported serial version ${serialVersion}`);
    }
  }
}

function validated(
  isEmpty: boolean,
  isOrdered: boolean,
  seedHash: number,
  theta: bigint,
  entries: BigUint64Array,
): CompactThetaSketch {
  checkEntries(wordsOf(entries), entries.length, theta, isOrdered);
  return CompactThetaSketch.fromParts(isEmpty, isOrdered, seedHash, theta, entries);
}

/** Serial versions 1 and 2: validated, ordered if the entries are actually in ascending order. */
function legacy(seedHash: number, theta: bigint, entries: BigUint64Array): CompactThetaSketch {
  const words = wordsOf(entries);
  checkEntries(words, entries.length, theta, false);
  return CompactThetaSketch.fromParts(false, isAscending(words, entries.length), seedHash, theta, entries);
}

function checkMemorySize(actual: number, expected: number): void {
  if (actual < expected) {
    throw new SketchFormatError(`at least ${expected} bytes expected, actual ${actual}`);
  }
}

function checkSeedHash(actual: number, expected: number): void {
  if (actual !== expected) {
    throw new SketchFormatError(`seed hash mismatch: expected ${expected}, actual ${actual}`);
  }
}

function checkEmptyV3(pre0: bigint, expectedSeedHash: number): void {
  const masked = pre0 & EMPTY_SKETCH_MASK;
  if (masked === EMPTY_SKETCH_TEST) return;
  if (masked === EMPTY_SKETCH_TEST_LEGACY) {
    checkSeedHash(Number(pre0 >> 48n), expectedSeedHash);
    return;
  }
  throw new SketchFormatError(`empty compact sketch preamble does not match: 0x${masked.toString(16)}`);
}

function readEntries(r: ByteReader, n: number): BigUint64Array {
  const src = r.bytesView(n * 8);
  const entries = new BigUint64Array(n);
  if (LITTLE_ENDIAN) {
    new Uint8Array(entries.buffer).set(src);
  } else {
    const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
    for (let i = 0; i < n; i++) entries[i] = view.getBigUint64(8 * i, true);
  }
  return entries;
}

function writeEntries(w: ByteWriter, entries: BigUint64Array): void {
  if (LITTLE_ENDIAN) {
    w.bytes(new Uint8Array(entries.buffer, entries.byteOffset, entries.byteLength));
  } else {
    for (let i = 0; i < entries.length; i++) w.u64(entries[i]!);
  }
}
