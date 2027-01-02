/*
 * Tuple sketches: the abstract base, the update sketch and the compact sketch.
 * Port of datasketches-cpp tuple/include/tuple_sketch.hpp and tuple_sketch_impl.hpp
 * (Java tuple/TupleSketch, UpdatableTupleSketch, CompactTupleSketch). Built on the Theta hash
 * table (src/theta/theta-hash-table.ts) with a summary per retained key.
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { SketchInput } from '../common/hash';
import { computeSeedHash } from '../common/murmur3';
import type { ResizeFactor } from '../common/resize-factor';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import type { SerDe } from '../common/serde';
import { BinomialBounds } from '../theta/binomial-bounds';
import { formatDouble } from '../common/format';
import { RAW_ENTRIES, type RawThetaEntries, type ThetaSetOpInput } from '../theta/raw-entries';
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
} from '../theta/theta-constants';
import {
  checkEntries,
  checkTheta,
  collectEntries,
  sortEntries,
  type EntryBuffer,
} from '../theta/theta-entries';
import { ThetaHashTable } from '../theta/theta-hash-table';
import { HI, LO, wordsOf } from '../theta/theta-words';
import type { ThetaSketch } from '../theta/theta-sketch';
import { defaultCopySummary, type TupleUpdatePolicy } from './tuple-policies';

const MAX_THETA_DOUBLE = 9223372036854775808; // static_cast<double>(LLONG_MAX) == 2^63

/** Serial version written by this library (and by C++ and Java). */
const SERIAL_VERSION = 3;
/** C++ legacy serial version, same layout as version 3. */
const SERIAL_VERSION_LEGACY = 1;
/** Java legacy serial versions (1 with the summary class name). */
const JAVA_SERIAL_VERSION_WITH_CLASS_NAME = 1;
const JAVA_SERIAL_VERSION_LEGACY = 2;
const SKETCH_FAMILY = 9;
const SKETCH_TYPE = 1;
const SKETCH_TYPE_LEGACY = 5;

const FLAG_IS_READ_ONLY = 1 << 1;
const FLAG_IS_EMPTY = 1 << 2;
const FLAG_IS_COMPACT = 1 << 3;
const FLAG_IS_ORDERED = 1 << 4;

// Java legacy flags (serial versions 1 and 2)
const LEGACY_FLAG_IS_EMPTY = 1 << 1;
const LEGACY_FLAG_HAS_ENTRIES = 1 << 2;
const LEGACY_FLAG_IS_THETA_INCLUDED = 1 << 3;

// Empty serial version 3 images (same rules as Java CompactTupleSketch): preamble longs 1,
// serial version 3, family 9, sketch type 1, byte 4 = 0; flags read-only, empty, compact set;
// big-endian and reserved bits clear. The ordered flag and the seed hash are ignored.
const EMPTY_SKETCH_MASK = 0x0000efffffffffffn;
const EMPTY_SKETCH_TEST = 0x00000e0001090301n;

/** One retained entry of a Tuple sketch. */
export interface TupleEntry<S> {
  /** 63-bit hash of the key */
  readonly hash: bigint;
  /** summary associated with the key */
  readonly summary: S;
}

function checkNumStdDevs(numStdDevs: number): void {
  if (numStdDevs !== 1 && numStdDevs !== 2 && numStdDevs !== 3) {
    throw new RangeError(`numStdDevs must be 1, 2 or 3, got ${numStdDevs}`);
  }
}

function formatSummary(summary: unknown): string {
  if (typeof summary === 'number') {
    return Number.isSafeInteger(summary) ? String(summary) : formatDouble(summary);
  }
  return String(summary);
}

/**
 * Base class of Tuple sketches: an extension of the Theta sketch that keeps a summary
 * associated with each retained key.
 * @typeParam S summary type
 */
export abstract class TupleSketch<S> implements ThetaSetOpInput<S>, Iterable<TupleEntry<S>> {
  /** True if this sketch represents an empty set (not the same as having no retained entries). */
  abstract isEmpty(): boolean;

  /** Theta as a positive integer between 0 and 2^63 - 1. */
  abstract getTheta64(): bigint;

  /** Number of retained entries. */
  abstract getNumRetained(): number;

  /** 16-bit hash of the seed that was used to hash the input. */
  abstract getSeedHash(): number;

  /** True if retained entries are in ascending order of their hashes. */
  abstract isOrdered(): boolean;

  /** @internal */
  abstract [RAW_ENTRIES](): RawThetaEntries<S>;

  /** True if the sketch is in estimation mode (as opposed to exact mode). */
  isEstimationMode(): boolean {
    return this.getTheta64() < MAX_THETA && !this.isEmpty();
  }

  /** Theta as a fraction from 0 to 1 (the effective sampling rate). */
  getTheta(): number {
    return Number(this.getTheta64()) / MAX_THETA_DOUBLE;
  }

  /** Estimate of the number of distinct keys in the input stream. */
  getEstimate(): number {
    return this.getNumRetained() / this.getTheta();
  }

  /**
   * Approximate lower error bound given a number of standard deviations, optionally over a
   * subset of the retained entries (for example the entries selected by a predicate).
   * @param numStdDevs 1, 2 or 3, corresponding to approximately 68%, 95% and 99.7% confidence
   * @param numSubsetEntries number of entries (at most the number retained) to estimate over
   * @throws RangeError if numStdDevs is not 1, 2 or 3
   */
  getLowerBound(numStdDevs: number, numSubsetEntries: number = this.getNumRetained()): number {
    checkNumStdDevs(numStdDevs);
    const n = Math.min(Math.max(0, Math.trunc(numSubsetEntries)), this.getNumRetained());
    if (!this.isEstimationMode()) return n;
    return BinomialBounds.getLowerBound(n, this.getTheta(), numStdDevs);
  }

  /**
   * Approximate upper error bound given a number of standard deviations, optionally over a
   * subset of the retained entries.
   * @param numStdDevs 1, 2 or 3, corresponding to approximately 68%, 95% and 99.7% confidence
   * @param numSubsetEntries number of entries (at most the number retained) to estimate over
   * @throws RangeError if numStdDevs is not 1, 2 or 3
   */
  getUpperBound(numStdDevs: number, numSubsetEntries: number = this.getNumRetained()): number {
    checkNumStdDevs(numStdDevs);
    const n = Math.min(Math.max(0, Math.trunc(numSubsetEntries)), this.getNumRetained());
    if (!this.isEstimationMode()) return n;
    return BinomialBounds.getUpperBound(n, this.getTheta(), numStdDevs);
  }

  /** Iterates over the retained entries (in ascending order of hashes if the sketch is ordered). */
  *[Symbol.iterator](): IterableIterator<TupleEntry<S>> {
    const { keys, summaries } = this[RAW_ENTRIES]();
    for (let i = 0; i < keys.length; i++) {
      const hash = keys[i]!;
      if (hash !== 0n) yield { hash, summary: summaries![i]! };
    }
  }

  /**
   * Human-readable summary of the sketch, in the same format as the C++ library.
   * @param printItems if true, also list the retained entries as `hash: summary`
   */
  toString(printItems = false): string {
    let s = '### Tuple sketch summary:\n';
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
      for (const { hash, summary } of this) s += `${hash}: ${formatSummary(summary)}\n`;
      s += '### End retained entries\n';
    }
    return s;
  }

  /** @internal */
  protected printSpecifics(): string {
    return '';
  }
}

/** Options of {@link CompactTupleSketch.deserialize}. */
export interface TupleDeserializeOptions<S> {
  /** Deserializer of the summaries. */
  serde: SerDe<S>;
  /** The seed the sketch was built with. Default {@link DEFAULT_SEED}. */
  seed?: Seed;
}

function requireSerde<S>(options: TupleDeserializeOptions<S> | undefined): SerDe<S> {
  const serde = options?.serde;
  if (serde === null || typeof serde !== 'object' || typeof serde.deserialize !== 'function') {
    throw new TypeError('options.serde must be a SerDe');
  }
  return serde;
}

/** Options of {@link UpdateTupleSketch}. */
export interface UpdateTupleSketchOptions<S, U> {
  /** Creates and updates summaries. */
  policy: TupleUpdatePolicy<S, U>;
  /** log2 of the nominal number of entries K, from 4 to 26 (default 12, i.e. K = 4096). */
  lgK?: number;
  /** Growth factor of the internal hash table (default {@link ResizeFactor.X8}). */
  resizeFactor?: ResizeFactor;
  /** Initial sampling probability, 0 < p <= 1 (default 1), stored as a 32-bit float. */
  p?: number;
  /** Hash seed (default 9001). Sketches built with different seeds cannot be combined. */
  seed?: Seed;
  /** Copies summaries when compacting or filtering (default {@link defaultCopySummary}). */
  copySummary?: (summary: S) => S;
}

/**
 * Tuple sketch that is built from input data via the update methods.
 * Each update hashes the key and applies the update value to the key's summary with the policy.
 *
 * @example
 * ```ts
 * const sketch = new UpdateTupleSketch<number, number>({ policy: new AccumulatorPolicy() });
 * sketch.update('user-1', 5);
 * const bytes = sketch.compact().serialize(new Float64SerDe());
 * ```
 * @typeParam S summary type
 * @typeParam U type of the update values
 */
export class UpdateTupleSketch<S, U = S> extends TupleSketch<S> {
  private readonly table: ThetaHashTable<S>;
  private readonly policy: TupleUpdatePolicy<S, U>;
  private readonly seedHash: number;
  private readonly copySummary: (summary: S) => S;

  /**
   * @throws RangeError for invalid options
   */
  constructor(options: UpdateTupleSketchOptions<S, U>) {
    super();
    if (options === undefined || options.policy === undefined)
      throw new TypeError('a summary policy is required');
    const lgK = checkLgK(options.lgK ?? DEFAULT_LG_K);
    const rf = checkResizeFactor(options.resizeFactor ?? DEFAULT_RESIZE_FACTOR);
    const p = checkSamplingProbability(options.p ?? 1);
    const seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.policy = options.policy;
    this.copySummary = options.copySummary ?? defaultCopySummary;
    this.seedHash = computeSeedHash(seed);
    const lgCurSize = startingSubMultiple(lgK + 1, MIN_LG_ARR, rf);
    this.table = new ThetaHashTable<S>(lgCurSize, lgK, rf, p, startingThetaFromP(p), seed, true);
  }

  /**
   * Updates the sketch with a key and a value. Safe integers and bigints are hashed as 64-bit
   * integers, other numbers as doubles, strings as UTF-8 and typed arrays as raw bytes. Empty
   * strings and empty arrays are ignored.
   */
  update(key: SketchInput, value: U): void {
    const t = this.table;
    if (!t.hashAndScreen(key)) return;
    this.apply(t.hashHi, t.hashLo, value);
  }

  /** Updates the sketch with a numeric key hashed as a double (C++ `update(double, value)`). */
  updateDouble(key: number, value: U): void {
    const t = this.table;
    if (!t.hashAndScreenDouble(key)) return;
    this.apply(t.hashHi, t.hashLo, value);
  }

  /**
   * Updates the sketch with a 64-bit integer key given as unsigned 32-bit halves (hashed like
   * the equivalent bigint key).
   * @internal
   */
  updateWord64(keyHi: number, keyLo: number, value: U): void {
    const t = this.table;
    if (!t.hashAndScreenWord64(keyHi, keyLo)) return;
    this.apply(t.hashHi, t.hashLo, value);
  }

  private apply(hi: number, lo: number, value: U): void {
    const t = this.table;
    const slot = t.find(hi, lo);
    if (slot < 0) {
      t.insert(~slot, hi, lo, this.policy.update(this.policy.create(), value));
    } else {
      t.summaries![slot] = this.policy.update(t.summaries![slot]!, value);
    }
  }

  /** True if no (non-empty) key was ever presented to the sketch. */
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

  /** Theta as an integer (2^63 - 1 while the sketch is empty, even if p < 1). */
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
   * Converts this sketch to a compact sketch (summaries are copied).
   * @param ordered produce an ordered sketch (default true)
   */
  compact(ordered = true): CompactTupleSketch<S> {
    return CompactTupleSketch.fromSketch(this, ordered, this.copySummary);
  }

  /**
   * Produces a compact sketch with the entries whose summaries satisfy a predicate.
   * @param predicate returns true for the summaries to keep
   */
  filter(predicate: (summary: S) => boolean): CompactTupleSketch<S> {
    return filterSketch(this, predicate, this.copySummary);
  }

  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<S> {
    return { keys: this.table.keys, words: this.table.words, summaries: this.table.summaries };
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

/** C++ `compact_tuple_sketch::filter(sketch, predicate)`. */
function filterSketch<S>(
  sketch: TupleSketch<S>,
  predicate: (summary: S) => boolean,
  copy: (s: S) => S,
): CompactTupleSketch<S> {
  const { keys, summaries } = sketch[RAW_ENTRIES]();
  const outKeys: bigint[] = [];
  const outSummaries: S[] = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k === 0n) continue;
    const s = summaries![i]!;
    if (predicate(s)) {
      outKeys.push(k);
      outSummaries.push(copy(s));
    }
  }
  return CompactTupleSketch.fromParts<S>(
    !sketch.isEstimationMode() && outKeys.length === 0,
    sketch.isOrdered(),
    sketch.getSeedHash(),
    sketch.getTheta64(),
    BigUint64Array.from(outKeys),
    outSummaries,
  );
}

/**
 * Immutable, serializable form of the Tuple sketch. Instances are obtained by compacting an
 * {@link UpdateTupleSketch}, as results of set operations, by conversion from a Theta sketch,
 * or by deserialization.
 * @typeParam S summary type
 */
export class CompactTupleSketch<S> extends TupleSketch<S> {
  private readonly empty: boolean;
  private readonly ordered: boolean;
  private readonly seedHash: number;
  private readonly theta: bigint;
  private readonly keys: BigUint64Array;
  private readonly keyWords: Uint32Array;
  private readonly summaries: (S | undefined)[];

  /**
   * Creates a compact sketch from its parts (keys and aligned summaries).
   * @internal
   */
  static fromParts<S>(
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    keys: BigUint64Array,
    summaries: (S | undefined)[],
  ): CompactTupleSketch<S> {
    return new CompactTupleSketch<S>(isEmpty, isOrdered, seedHash, theta, keys, summaries);
  }

  private constructor(
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    keys: BigUint64Array,
    summaries: (S | undefined)[],
  ) {
    super();
    this.empty = isEmpty;
    this.ordered = isOrdered || keys.length <= 1;
    this.seedHash = seedHash;
    this.theta = theta;
    this.keys = keys;
    this.keyWords = wordsOf(keys);
    this.summaries = summaries;
  }

  /**
   * Creates a compact copy of any Tuple sketch (summaries are copied).
   * @param sketch the sketch to copy
   * @param ordered if true the result is ordered (default true)
   * @param copySummary copies a summary (default {@link defaultCopySummary})
   */
  static fromSketch<S>(
    sketch: TupleSketch<S>,
    ordered = true,
    copySummary: (summary: S) => S = defaultCopySummary,
  ): CompactTupleSketch<S> {
    const isEmpty = sketch.isEmpty();
    let buf: EntryBuffer<S> | null = null;
    if (!isEmpty) {
      const raw = sketch[RAW_ENTRIES]();
      buf = collectEntries(raw.words, raw.summaries, null, copySummary, sketch.getNumRetained());
      if (ordered && !sketch.isOrdered()) sortEntries(buf.keys, buf.summaries);
    }
    return new CompactTupleSketch<S>(
      isEmpty,
      sketch.isOrdered() || ordered,
      sketch.getSeedHash(),
      sketch.getTheta64(),
      buf?.keys ?? new BigUint64Array(0),
      buf?.summaries ?? [],
    );
  }

  /**
   * Creates a Tuple sketch from a Theta sketch, associating the same summary with every
   * retained hash (C++ `compact_tuple_sketch(theta_sketch, summary)`). This allows mixing
   * Theta sketches into Tuple set operations.
   * @param sketch the Theta sketch
   * @param summary the summary of every entry (copied for each entry)
   * @param ordered if true the result is ordered (default true)
   * @param copySummary copies a summary (default {@link defaultCopySummary})
   */
  static fromThetaSketch<S>(
    sketch: ThetaSketch,
    summary: S,
    ordered = true,
    copySummary: (summary: S) => S = defaultCopySummary,
  ): CompactTupleSketch<S> {
    const keys = collectEntries<never>(
      sketch[RAW_ENTRIES]().words,
      null,
      null,
      undefined,
      sketch.getNumRetained(),
    ).keys;
    const summaries = new Array<S>(keys.length);
    for (let i = 0; i < keys.length; i++) summaries[i] = copySummary(summary);
    if (ordered && !sketch.isOrdered()) sortEntries(keys, null);
    return new CompactTupleSketch<S>(
      sketch.isEmpty(),
      sketch.isOrdered() || ordered,
      sketch.getSeedHash(),
      sketch.getTheta64(),
      keys,
      summaries,
    );
  }

  /** True if this sketch represents an empty set. */
  isEmpty(): boolean {
    return this.empty;
  }

  /** True if entries are in ascending order of their hashes. */
  isOrdered(): boolean {
    return this.ordered;
  }

  /** Theta as an integer between 0 and 2^63 - 1. */
  getTheta64(): bigint {
    return this.theta;
  }

  /** Number of retained entries. */
  getNumRetained(): number {
    return this.keys.length;
  }

  /** Seed hash of the sketch (0 for an empty sketch, which carries no hashes). */
  getSeedHash(): number {
    return this.empty ? 0 : this.seedHash;
  }

  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<S> {
    return { keys: this.keys, words: this.keyWords, summaries: this.summaries };
  }

  /**
   * Produces a compact sketch with the entries whose summaries satisfy a predicate.
   * @param predicate returns true for the summaries to keep
   * @param copySummary copies a summary (default {@link defaultCopySummary})
   */
  filter(
    predicate: (summary: S) => boolean,
    copySummary: (summary: S) => S = defaultCopySummary,
  ): CompactTupleSketch<S> {
    return filterSketch(this, predicate, copySummary);
  }

  private getPreambleLongs(): number {
    return this.isEstimationMode() ? 3 : this.isEmpty() || this.keys.length === 1 ? 1 : 2;
  }

  /**
   * Size in bytes of the serialized sketch.
   * @param serde serializer of the summaries
   */
  getSerializedSizeBytes(serde: SerDe<S>): number {
    let size = 8 * this.getPreambleLongs() + 8 * this.keys.length;
    for (let i = 0; i < this.keys.length; i++) size += serde.sizeOfItem(this.summaries[i]!);
    return size;
  }

  /**
   * Serializes the sketch (serial version 3), compatible with the C++ `compact_tuple_sketch`
   * and Java `CompactTupleSketch` formats. Each key is followed by its serialized summary.
   * @param serde serializer of the summaries (for example {@link Float64SerDe} for C++
   *   `tuple_sketch<double>`, or a Java-compatible summary SerDe)
   */
  serialize(serde: SerDe<S>): Uint8Array {
    const n = this.keys.length;
    const preambleLongs = this.getPreambleLongs();
    const w = new ByteWriter(8 * preambleLongs + 16 * n);
    w.u8(preambleLongs).u8(SERIAL_VERSION).u8(SKETCH_FAMILY).u8(SKETCH_TYPE).u8(0);
    const flags =
      FLAG_IS_COMPACT |
      FLAG_IS_READ_ONLY |
      (this.isEmpty() ? FLAG_IS_EMPTY : 0) |
      (this.isOrdered() ? FLAG_IS_ORDERED : 0);
    w.u8(flags).u16(this.getSeedHash());
    if (preambleLongs > 1) w.u32(n).u32(0);
    if (this.isEstimationMode()) w.u64(this.theta);
    const one: S[] = [undefined as unknown as S];
    const kw = this.keyWords;
    for (let i = 0; i < n; i++) {
      w.u32(kw[2 * i + LO]!).u32(kw[2 * i + HI]!);
      one[0] = this.summaries[i]!;
      serde.serialize(w, one);
    }
    return w.toBytes();
  }

  /**
   * Deserializes a compact Tuple sketch serialized by this library, C++, Java or Python.
   * Supports serial version 3, the C++ legacy serial version 1 (sketch type 5) and the Java
   * legacy serial versions 1 and 2.
   * @param bytes serialized sketch
   * @param options the deserializer of the summaries and the seed that was used to hash the
   *   input (default 9001)
   * @throws SketchFormatError if the bytes are truncated or malformed, or the seed hash does not match
   * @throws TypeError if `options.serde` is missing
   */
  static deserialize<S>(bytes: Uint8Array, options: TupleDeserializeOptions<S>): CompactTupleSketch<S> {
    const serde = requireSerde(options);
    const expectedSeedHash = computeSeedHash(normalizeSeed(options.seed ?? DEFAULT_SEED));
    const r = new ByteReader(bytes);
    const preambleLongs = r.u8();
    const serialVersion = r.u8();
    const family = r.u8();
    const type = r.u8();
    if (family !== SKETCH_FAMILY) {
      throw new SketchFormatError(`sketch family mismatch: expected ${SKETCH_FAMILY}, actual ${family}`);
    }
    if (
      (serialVersion === JAVA_SERIAL_VERSION_WITH_CLASS_NAME ||
        serialVersion === JAVA_SERIAL_VERSION_LEGACY) &&
      type === SKETCH_TYPE
    ) {
      return deserializeJavaLegacy(r, serialVersion, serde, expectedSeedHash);
    }
    if (bytes.length < 8) throw new SketchFormatError(`at least 8 bytes expected, actual ${bytes.length}`);
    if (serialVersion !== SERIAL_VERSION && serialVersion !== SERIAL_VERSION_LEGACY) {
      throw new SketchFormatError(
        `serial version mismatch: expected ${SERIAL_VERSION} or ${SERIAL_VERSION_LEGACY}, actual ${serialVersion}`,
      );
    }
    if (type !== SKETCH_TYPE && type !== SKETCH_TYPE_LEGACY) {
      throw new SketchFormatError(
        `sketch type mismatch: expected ${SKETCH_TYPE} or ${SKETCH_TYPE_LEGACY}, actual ${type}`,
      );
    }
    r.u8(); // unused
    const flags = r.u8();
    const seedHash = r.u16();
    const isEmpty = (flags & FLAG_IS_EMPTY) !== 0;
    if (!isEmpty && seedHash !== expectedSeedHash) {
      throw new SketchFormatError(`seed hash mismatch: expected ${expectedSeedHash}, actual ${seedHash}`);
    }
    if (isEmpty && serialVersion === SERIAL_VERSION) {
      const masked = r.seek(0).u64() & EMPTY_SKETCH_MASK;
      if (masked !== EMPTY_SKETCH_TEST) {
        throw new SketchFormatError(
          `empty compact tuple sketch preamble does not match: 0x${masked.toString(16)}`,
        );
      }
      r.seek(8);
    }
    let theta = MAX_THETA;
    let numEntries = 0;
    if (!isEmpty) {
      if (preambleLongs === 1) {
        numEntries = 1;
      } else {
        numEntries = r.u32();
        r.u32(); // unused
        if (preambleLongs > 2) theta = r.u64();
      }
    }
    r.need(8 * numEntries, 'keys');
    const keys = new BigUint64Array(numEntries);
    const kw = wordsOf(keys);
    const summaries = new Array<S>(numEntries);
    for (let i = 0; i < numEntries; i++) {
      kw[2 * i + LO] = r.u32();
      kw[2 * i + HI] = r.u32();
      summaries[i] = readSummary(r, serde);
    }
    const isOrdered = (flags & FLAG_IS_ORDERED) !== 0;
    if (!isEmpty) checkEntries(kw, numEntries, theta, isOrdered);
    return new CompactTupleSketch<S>(isEmpty, isOrdered, seedHash, theta, keys, summaries);
  }
}

function readSummary<S>(r: ByteReader, serde: SerDe<S>): S {
  const items = serde.deserialize(r, 1);
  if (items.length !== 1) throw new SketchFormatError('summary deserializer returned no item');
  return items[0]!;
}

/** Java legacy serial versions 1 and 2: packed fields after the flags at byte 4. */
function deserializeJavaLegacy<S>(
  r: ByteReader,
  serialVersion: number,
  serde: SerDe<S>,
  expectedSeedHash: number,
): CompactTupleSketch<S> {
  const flags = r.u8();
  const isEmpty = (flags & LEGACY_FLAG_IS_EMPTY) !== 0;
  // the legacy format was always written with the default seed
  const defaultSeedHash = computeSeedHash(DEFAULT_SEED);
  if (!isEmpty && expectedSeedHash !== defaultSeedHash) {
    throw new SketchFormatError(
      `seed hash mismatch: expected ${expectedSeedHash}, actual ${defaultSeedHash}`,
    );
  }
  const theta = (flags & LEGACY_FLAG_IS_THETA_INCLUDED) !== 0 ? r.u64() : MAX_THETA;
  checkTheta(theta);
  let keys = new BigUint64Array(0);
  let summaries: S[] = [];
  if ((flags & LEGACY_FLAG_HAS_ENTRIES) !== 0) {
    let classNameLength = 0;
    if (serialVersion === JAVA_SERIAL_VERSION_WITH_CLASS_NAME) classNameLength = r.u8();
    const count = r.i32();
    if (serialVersion === JAVA_SERIAL_VERSION_WITH_CLASS_NAME) r.skip(classNameLength);
    if (count < 0 || count * 8 > r.remaining) {
      throw new SketchFormatError(`invalid retained entries count: ${count}`);
    }
    keys = new BigUint64Array(count);
    const kw = wordsOf(keys);
    for (let i = 0; i < count; i++) {
      kw[2 * i + LO] = r.u32();
      kw[2 * i + HI] = r.u32();
    }
    summaries = new Array<S>(count);
    for (let i = 0; i < count; i++) summaries[i] = readSummary(r, serde);
    checkEntries(kw, count, theta, false);
  }
  // the legacy format has no ordered flag
  return CompactTupleSketch.fromParts<S>(isEmpty, keys.length <= 1, expectedSeedHash, theta, keys, summaries);
}
