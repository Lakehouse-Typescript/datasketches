/*
 * Array-of-doubles Tuple sketches: each key has a fixed-size array of double values.
 * Port of datasketches-cpp tuple/include/array_tuple_*.hpp and array_of_doubles_sketch.hpp
 * (Java tuple/arrayofdoubles). Compact sketches use the format shared by C++ and Java; update
 * sketches and unions can also be serialized in the Java-only formats
 * (ArrayOfDoublesQuickSelectSketch and ArrayOfDoublesUnion images).
 */

import { checkOptions } from '../common/options';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import type { SketchInput } from '../common/hash';
import { computeSeedHash } from '../common/murmur3';
import type { ResizeFactor } from '../common/resize-factor';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import { RAW_ENTRIES, type RawThetaEntries } from '../theta/raw-entries';
import {
  DEFAULT_LG_K,
  DEFAULT_RESIZE_FACTOR,
  MAX_LG_K,
  MAX_THETA,
  MIN_LG_ARR,
  MIN_LG_K,
  checkLgK,
  checkResizeFactor,
  checkSamplingProbability,
  startingSubMultiple,
  startingThetaFromP,
} from '../theta/theta-constants';
import { checkEntries, checkTheta, collectEntries, sortEntries } from '../theta/theta-entries';
import { ThetaHashTable, getCapacity } from '../theta/theta-hash-table';
import { LO, wordsOf } from '../theta/theta-words';
import {
  ThetaIntersectionBase,
  ThetaSetDifferenceBase,
  ThetaUnionBase,
  type SummaryHandler,
} from '../theta/theta-set-op-base';
import type { ThetaSketch } from '../theta/theta-sketch';
import { TupleSketch } from './tuple-sketch';

const SERIAL_VERSION = 1;
const SKETCH_FAMILY = 9;
const SKETCH_TYPE_QUICK_SELECT = 2;
const SKETCH_TYPE_COMPACT = 3;
const SKETCH_TYPE_UNION = 4;

// flags (C++ compact_array_tuple_sketch and Java ArrayOfDoublesSketch.Flags)
const FLAG_IS_IN_SAMPLING_MODE = 1 << 1;
const FLAG_IS_EMPTY = 1 << 2;
const FLAG_HAS_ENTRIES = 1 << 3;
const FLAG_IS_ORDERED = 1 << 4;

const QUICK_SELECT_ENTRIES_START = 32;
const UNION_PREAMBLE_BYTES = 16;
const MAX_NUM_VALUES = 255;

const LITTLE_ENDIAN = LO === 0;

/** Writes doubles in little-endian order (in bulk on little-endian platforms). */
function writeValues(w: ByteWriter, values: Float64Array): void {
  if (LITTLE_ENDIAN) {
    w.bytes(new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
  } else {
    for (let i = 0; i < values.length; i++) w.f64(values[i]!);
  }
}

/** Reads `count` little-endian doubles into a new array (in bulk on little-endian platforms). */
function readValues(r: ByteReader, count: number): Float64Array {
  const values = new Float64Array(count);
  if (LITTLE_ENDIAN) {
    new Uint8Array(values.buffer).set(r.bytesView(8 * count));
  } else {
    for (let i = 0; i < count; i++) values[i] = r.f64();
  }
  return values;
}

/** Reads `count` little-endian 64-bit keys (in bulk on little-endian platforms). */
function readKeys(r: ByteReader, count: number): BigUint64Array {
  const keys = new BigUint64Array(count);
  if (LITTLE_ENDIAN) {
    new Uint8Array(keys.buffer).set(r.bytesView(8 * count));
  } else {
    for (let i = 0; i < count; i++) keys[i] = r.u64();
  }
  return keys;
}

function checkNumValues(numValues: number): number {
  if (!Number.isInteger(numValues) || numValues < 1 || numValues > MAX_NUM_VALUES) {
    throw new RangeError(`numValues must be an integer from 1 to ${MAX_NUM_VALUES}, got ${numValues}`);
  }
  return numValues;
}

function checkSameNumValues(expected: number, actual: number, what: string): void {
  if (expected !== actual) {
    throw new Error(`number of values mismatch: ${what} has ${expected}, sketch has ${actual}`);
  }
}

const copyValues = (values: Float64Array): Float64Array => values.slice();

/** Summary handler that sums the arrays of common keys (C++ default array tuple union policy). */
const SUM_HANDLER: SummaryHandler<Float64Array> = {
  copy: copyValues,
  merge: (internal, incoming) => {
    for (let i = 0; i < internal.length; i++) internal[i] = internal[i]! + incoming[i]!;
    return internal;
  },
};

/**
 * Base class of array-of-doubles sketches (Java `ArrayOfDoublesSketch`): a Tuple sketch whose
 * summary is a Float64Array of {@link getNumValues} values.
 */
export abstract class ArrayOfDoublesSketch extends TupleSketch<Float64Array> {
  /** Number of double values per key. */
  abstract getNumValues(): number;
}

/**
 * Options of {@link ArrayOfDoublesUpdateSketch.deserialize}, {@link ArrayOfDoublesCompactSketch.deserialize}
 * and {@link ArrayOfDoublesUnion.deserialize}.
 */
export interface ArrayOfDoublesDeserializeOptions {
  /** The seed the sketch was built with. Default {@link DEFAULT_SEED}. */
  seed?: Seed;
}

/** Options of {@link ArrayOfDoublesUpdateSketch}. */
export interface ArrayOfDoublesUpdateSketchOptions {
  /** log2 of the nominal number of entries K, from 4 to 26 (default 12, i.e. K = 4096). */
  lgK?: number;
  /** Growth factor of the internal hash table (default {@link ResizeFactor.X8}). */
  resizeFactor?: ResizeFactor;
  /** Initial sampling probability, 0 < p <= 1 (default 1), stored as a 32-bit float. */
  p?: number;
  /** Hash seed (default 9001). */
  seed?: Seed;
  /** Number of double values per key, 1 to 255 (default 1). Java supports up to 127. */
  numValues?: number;
}

/**
 * Array-of-doubles sketch built from input data (C++ `update_array_of_doubles_sketch`, Java
 * `ArrayOfDoublesUpdatableSketch`): the values of updates with the same key are summed.
 *
 * @example
 * ```ts
 * const sketch = new ArrayOfDoublesUpdateSketch({ numValues: 2 });
 * sketch.update('user-1', [1, 9.5]);
 * const bytes = sketch.compact().serialize();
 * ```
 */
export class ArrayOfDoublesUpdateSketch extends ArrayOfDoublesSketch {
  private table: ThetaHashTable<Float64Array>;
  private readonly numValues: number;
  private readonly seed: bigint;
  private readonly seedHash: number;

  /**
   * @throws RangeError for invalid options
   */
  constructor(options: ArrayOfDoublesUpdateSketchOptions = {}) {
    super();
    const lgK = checkLgK(options.lgK ?? DEFAULT_LG_K);
    const rf = checkResizeFactor(options.resizeFactor ?? DEFAULT_RESIZE_FACTOR);
    const p = checkSamplingProbability(options.p ?? 1);
    this.seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.seedHash = computeSeedHash(this.seed);
    this.numValues = checkNumValues(options.numValues ?? 1);
    const lgCurSize = startingSubMultiple(lgK + 1, MIN_LG_ARR, rf);
    this.table = new ThetaHashTable<Float64Array>(
      lgCurSize,
      lgK,
      rf,
      p,
      startingThetaFromP(p),
      this.seed,
      true,
    );
  }

  /**
   * Updates the sketch with a key and an array of values, which are added to the values
   * already associated with the key.
   * @param key hashed like `UpdateThetaSketch.update`
   * @param values exactly {@link getNumValues} values
   * @throws RangeError if the number of values does not match
   */
  update(key: SketchInput, values: ArrayLike<number>): void {
    this.checkValues(values);
    const t = this.table;
    if (!t.hashAndScreen(key)) return;
    this.apply(t.hashHi, t.hashLo, values);
  }

  /** Like {@link update} but always hashes the key as a double (C++ `update(double, values)`). */
  updateDouble(key: number, values: ArrayLike<number>): void {
    this.checkValues(values);
    const t = this.table;
    if (!t.hashAndScreenDouble(key)) return;
    this.apply(t.hashHi, t.hashLo, values);
  }

  private checkValues(values: ArrayLike<number>): void {
    if (values.length !== this.numValues) {
      throw new RangeError(
        `input array of values must have ${this.numValues} elements, but has ${values.length}`,
      );
    }
  }

  private apply(hi: number, lo: number, values: ArrayLike<number>): void {
    const t = this.table;
    const slot = t.find(hi, lo);
    const n = this.numValues;
    if (slot < 0) {
      const s = new Float64Array(n);
      for (let i = 0; i < n; i++) s[i] = 0 + values[i]!;
      t.insert(~slot, hi, lo, s);
    } else {
      const s = t.summaries![slot]!;
      for (let i = 0; i < n; i++) s[i] = s[i]! + values[i]!;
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

  /** Number of double values per key. */
  getNumValues(): number {
    return this.numValues;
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
   * Converts this sketch to a compact sketch (values are copied).
   * @param ordered produce an ordered sketch (default true). Java writes unordered compact sketches.
   */
  compact(ordered = true): ArrayOfDoublesCompactSketch {
    return ArrayOfDoublesCompactSketch.fromSketch(this, ordered);
  }

  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<Float64Array> {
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

  /**
   * Serializes the update sketch in the Java `ArrayOfDoublesQuickSelectSketch` format (the whole
   * hash table), which Java can heapify or wrap as an updatable sketch. C++ has no equivalent;
   * use {@link compact} for a portable form.
   */
  serialize(): Uint8Array {
    return serializeQuickSelect(this.table, this.numValues, this.seedHash);
  }

  /**
   * Deserializes an update sketch serialized in the Java `ArrayOfDoublesQuickSelectSketch` format.
   * @param bytes serialized sketch
   * @param options the seed that was used to hash the input (default 9001)
   * @throws SketchFormatError if the bytes are truncated or malformed, or the seed hash does not match
   */
  static deserialize(
    bytes: Uint8Array,
    options: ArrayOfDoublesDeserializeOptions = {},
  ): ArrayOfDoublesUpdateSketch {
    checkOptions(options, 'ArrayOfDoublesUpdateSketch.deserialize');
    const s = normalizeSeed(options.seed ?? DEFAULT_SEED);
    const { table, numValues } = deserializeQuickSelect(new ByteReader(bytes), s);
    const sketch = new ArrayOfDoublesUpdateSketch({ numValues, seed: s });
    sketch.table = table;
    return sketch;
  }
}

/** Java ArrayOfDoublesQuickSelectSketch image of a hash table. */
function serializeQuickSelect(
  table: ThetaHashTable<Float64Array>,
  numValues: number,
  seedHash: number,
): Uint8Array {
  const capacity = table.keys.length;
  const count = table.numEntries;
  const w = new ByteWriter(QUICK_SELECT_ENTRIES_START + (8 + 8 * numValues) * capacity);
  const flags =
    (table.p < 1 ? FLAG_IS_IN_SAMPLING_MODE : 0) |
    (table.isEmpty ? FLAG_IS_EMPTY : 0) |
    (count > 0 ? FLAG_HAS_ENTRIES : 0);
  w.u8(1)
    .u8(SERIAL_VERSION)
    .u8(SKETCH_FAMILY)
    .u8(SKETCH_TYPE_QUICK_SELECT)
    .u8(flags)
    .u8(numValues)
    .u16(seedHash);
  w.u64(table.theta);
  w.u8(table.lgNomSize).u8(table.lgCurSize).u8(table.rf).u8(0).f32(table.p);
  w.u32(count).u32(0);
  if (count > 0) {
    if (LITTLE_ENDIAN) {
      w.bytes(new Uint8Array(table.keys.buffer, table.keys.byteOffset, table.keys.byteLength));
    } else {
      for (let i = 0; i < capacity; i++) w.u64(table.keys[i]!);
    }
    const summaries = table.summaries!;
    const values = new Float64Array(capacity * numValues);
    const kw = table.words;
    for (let i = 0; i < capacity; i++) {
      const s = summaries[i];
      if ((kw[2 * i]! | kw[2 * i + 1]!) !== 0 && s !== undefined)
        for (let j = 0; j < numValues; j++) values[i * numValues + j] = s[j]!;
    }
    writeValues(w, values);
  } else {
    w.zeros((8 + 8 * numValues) * capacity);
  }
  return w.toBytes();
}

/** Parses a Java ArrayOfDoublesQuickSelectSketch image (also the gadget of a union image). */
function deserializeQuickSelect(
  r: ByteReader,
  seed: bigint,
): { table: ThetaHashTable<Float64Array>; numValues: number } {
  const base = r.position;
  r.need(QUICK_SELECT_ENTRIES_START, 'quick select sketch preamble');
  r.u8(); // preamble longs
  const serialVersion = r.u8();
  const family = r.u8();
  const type = r.u8();
  const flags = r.u8();
  const numValues = r.u8();
  const seedHash = r.u16();
  if (family !== SKETCH_FAMILY)
    throw new SketchFormatError(`sketch family mismatch: expected 9, actual ${family}`);
  if (type !== SKETCH_TYPE_QUICK_SELECT) {
    throw new SketchFormatError(`sketch type mismatch: expected ${SKETCH_TYPE_QUICK_SELECT}, actual ${type}`);
  }
  if (serialVersion !== SERIAL_VERSION) {
    throw new SketchFormatError(
      `serial version mismatch: expected ${SERIAL_VERSION}, actual ${serialVersion}`,
    );
  }
  const expectedSeedHash = computeSeedHash(seed);
  if (seedHash !== expectedSeedHash) {
    throw new SketchFormatError(`seed hash mismatch: expected ${expectedSeedHash}, actual ${seedHash}`);
  }
  const theta = r.u64();
  const lgNom = r.u8();
  const lgCur = r.u8();
  const lgRf = r.u8();
  r.u8();
  const p = r.f32();
  let count = r.u32();
  r.u32();
  if (
    numValues < 1 ||
    lgNom < MIN_LG_K ||
    lgNom > MAX_LG_K ||
    lgCur < MIN_LG_ARR ||
    lgCur > Math.max(lgNom + 1, MIN_LG_ARR) ||
    lgRf > 3 ||
    !(p > 0 && p <= 1) ||
    theta > MAX_THETA ||
    theta === 0n
  ) {
    throw new SketchFormatError(
      `possible corruption: numValues ${numValues}, lgNomEntries ${lgNom}, lgCurrentCapacity ${lgCur}, lgRF ${lgRf}, p ${p}`,
    );
  }
  const capacity = 2 ** lgCur;
  if ((flags & FLAG_HAS_ENTRIES) === 0) count = 0;
  // every implementation grows or rebuilds the table as soon as it holds more entries than this
  if (count > getCapacity(lgCur, lgNom)) {
    throw new SketchFormatError(`possible corruption: invalid retained entries: ${count}`);
  }
  r.seek(base + QUICK_SELECT_ENTRIES_START);
  r.need((8 + 8 * numValues) * capacity, 'quick select sketch entries');
  // a sketch with entries is not empty, whatever the flag says
  const isEmpty = (flags & FLAG_IS_EMPTY) !== 0 && count === 0;
  const table = new ThetaHashTable<Float64Array>(
    lgCur,
    lgNom,
    lgRf as ResizeFactor,
    p,
    theta,
    seed,
    true,
    isEmpty,
  );
  if (count > 0) {
    const keyBytes = r.bytesView(8 * capacity);
    const keys = new BigUint64Array(capacity);
    if (LITTLE_ENDIAN) {
      new Uint8Array(keys.buffer).set(keyBytes);
    } else {
      const view = new DataView(keyBytes.buffer, keyBytes.byteOffset, keyBytes.byteLength);
      for (let i = 0; i < capacity; i++) keys[i] = view.getBigUint64(8 * i, true);
    }
    const summaries = new Array<Float64Array | undefined>(capacity);
    const values = readValues(r, capacity * numValues);
    const kw = wordsOf(keys);
    let nonZero = 0;
    for (let i = 0; i < capacity; i++) {
      if ((kw[2 * i]! | kw[2 * i + 1]!) !== 0) {
        summaries[i] = values.subarray(i * numValues, (i + 1) * numValues);
        nonZero++;
      }
    }
    // every retained key must be below theta
    const retained = collectEntries<never>(kw, null, null).words;
    checkEntries(retained, retained.length >>> 1, theta, false);
    if (nonZero !== count) {
      throw new SketchFormatError(`possible corruption: ${nonZero} keys in the table, ${count} expected`);
    }
    table.keys = keys;
    table.words = wordsOf(keys);
    table.summaries = summaries;
    table.numEntries = count;
  } else {
    r.skip((8 + 8 * numValues) * capacity);
  }
  return { table, numValues };
}

/**
 * Immutable, serializable array-of-doubles sketch (C++ `compact_array_of_doubles_sketch`, Java
 * `ArrayOfDoublesCompactSketch`).
 */
export class ArrayOfDoublesCompactSketch extends ArrayOfDoublesSketch {
  private readonly numValues: number;
  private readonly empty: boolean;
  private readonly ordered: boolean;
  private readonly seedHash: number;
  private readonly theta: bigint;
  private readonly keys: BigUint64Array;
  private readonly keyWords: Uint32Array;
  private readonly summaries: (Float64Array | undefined)[];

  /**
   * Creates a compact sketch from its parts.
   * @internal
   */
  static fromParts(
    numValues: number,
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    keys: BigUint64Array,
    summaries: (Float64Array | undefined)[],
  ): ArrayOfDoublesCompactSketch {
    return new ArrayOfDoublesCompactSketch(numValues, isEmpty, isOrdered, seedHash, theta, keys, summaries);
  }

  private constructor(
    numValues: number,
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    keys: BigUint64Array,
    summaries: (Float64Array | undefined)[],
  ) {
    super();
    this.numValues = numValues;
    this.empty = isEmpty;
    this.ordered = isOrdered || keys.length <= 1;
    this.seedHash = seedHash;
    this.theta = theta;
    this.keys = keys;
    this.keyWords = wordsOf(keys);
    this.summaries = summaries;
  }

  /**
   * Creates a compact copy of an array-of-doubles sketch (values are copied).
   * @param sketch the sketch to copy
   * @param ordered if true the result is ordered (default true)
   */
  static fromSketch(sketch: ArrayOfDoublesSketch, ordered = true): ArrayOfDoublesCompactSketch {
    const isEmpty = sketch.isEmpty();
    let keys: BigUint64Array = new BigUint64Array(0);
    let summaries: (Float64Array | undefined)[] = [];
    if (!isEmpty) {
      const raw = sketch[RAW_ENTRIES]();
      // collect references, sort, then copy all values into one buffer (views per entry)
      const buf = collectEntries(raw.words, raw.summaries, null, undefined, sketch.getNumRetained());
      if (ordered && !sketch.isOrdered()) sortEntries(buf.keys, buf.summaries);
      keys = buf.keys;
      const nv = sketch.getNumValues();
      const n = keys.length;
      const flat = new Float64Array(n * nv);
      const src = buf.summaries!;
      summaries = new Array<Float64Array>(n);
      for (let i = 0; i < n; i++) {
        const v = src[i]!;
        for (let j = 0; j < nv; j++) flat[i * nv + j] = v[j]!;
        summaries[i] = flat.subarray(i * nv, (i + 1) * nv);
      }
    }
    return new ArrayOfDoublesCompactSketch(
      sketch.getNumValues(),
      isEmpty,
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

  /** Number of double values per key. */
  getNumValues(): number {
    return this.numValues;
  }

  /** @internal */
  [RAW_ENTRIES](): RawThetaEntries<Float64Array> {
    return { keys: this.keys, words: this.keyWords, summaries: this.summaries };
  }

  /** Size in bytes of the serialized sketch. */
  getSerializedSizeBytes(): number {
    const n = this.keys.length;
    return 16 + (n > 0 ? 8 : 0) + (8 + 8 * this.numValues) * n;
  }

  /**
   * Serializes the sketch in the format shared by C++ and Java (serial version 1, sketch type 3):
   * preamble with theta, then all keys, then all values. An unordered sketch built the same way
   * as in Java serializes to the same bytes as Java.
   */
  serialize(): Uint8Array {
    const n = this.keys.length;
    const w = new ByteWriter(this.getSerializedSizeBytes());
    const flags =
      (this.isEmpty() ? FLAG_IS_EMPTY : 0) |
      (n > 0 ? FLAG_HAS_ENTRIES : 0) |
      (this.isOrdered() ? FLAG_IS_ORDERED : 0);
    w.u8(1).u8(SERIAL_VERSION).u8(SKETCH_FAMILY).u8(SKETCH_TYPE_COMPACT).u8(flags).u8(this.numValues);
    w.u16(this.getSeedHash()).u64(this.theta);
    if (n > 0) {
      w.u32(n).u32(0);
      if (LITTLE_ENDIAN) {
        w.bytes(new Uint8Array(this.keys.buffer, this.keys.byteOffset, this.keys.byteLength));
      } else {
        for (let i = 0; i < n; i++) w.u64(this.keys[i]!);
      }
      const nv = this.numValues;
      const values = new Float64Array(n * nv);
      for (let i = 0; i < n; i++) {
        const v = this.summaries[i]!;
        for (let j = 0; j < nv; j++) values[i * nv + j] = v[j]!;
      }
      writeValues(w, values);
    }
    return w.toBytes();
  }

  /**
   * Deserializes a compact array-of-doubles sketch serialized by this library, C++ or Java.
   * @param bytes serialized sketch
   * @param options the seed that was used to hash the input (default 9001)
   * @throws SketchFormatError if the bytes are truncated or malformed, or the seed hash does not match
   */
  static deserialize(
    bytes: Uint8Array,
    options: ArrayOfDoublesDeserializeOptions = {},
  ): ArrayOfDoublesCompactSketch {
    checkOptions(options, 'ArrayOfDoublesCompactSketch.deserialize');
    const r = new ByteReader(bytes);
    if (bytes.length < 16) throw new SketchFormatError(`at least 16 bytes expected, actual ${bytes.length}`);
    r.u8(); // preamble longs (unused)
    const serialVersion = r.u8();
    const family = r.u8();
    const type = r.u8();
    const flags = r.u8();
    const numValues = r.u8();
    const seedHash = r.u16();
    if (serialVersion !== SERIAL_VERSION) {
      throw new SketchFormatError(
        `serial version mismatch: expected ${SERIAL_VERSION}, actual ${serialVersion}`,
      );
    }
    if (family !== SKETCH_FAMILY)
      throw new SketchFormatError(`sketch family mismatch: expected 9, actual ${family}`);
    if (type !== SKETCH_TYPE_COMPACT) {
      throw new SketchFormatError(`sketch type mismatch: expected ${SKETCH_TYPE_COMPACT}, actual ${type}`);
    }
    if (numValues < 1) throw new SketchFormatError(`possible corruption: numValues ${numValues}`);
    const hasEntries = (flags & FLAG_HAS_ENTRIES) !== 0;
    // the seed hash of an empty image is ignored (Java writes 0); as in Java, any other image must
    // carry the expected one
    if (hasEntries || (flags & FLAG_IS_EMPTY) === 0) {
      const expected = computeSeedHash(normalizeSeed(options.seed ?? DEFAULT_SEED));
      if (seedHash !== expected) {
        throw new SketchFormatError(`seed hash mismatch: expected ${expected}, actual ${seedHash}`);
      }
    }
    const theta = r.u64();
    let keys: BigUint64Array = new BigUint64Array(0);
    let summaries: Float64Array[] = [];
    if (hasEntries) {
      const n = r.u32();
      r.u32(); // unused
      r.need((8 + 8 * numValues) * n, 'entries');
      keys = readKeys(r, n);
      const values = readValues(r, n * numValues);
      summaries = new Array<Float64Array>(n);
      for (let i = 0; i < n; i++) summaries[i] = values.subarray(i * numValues, (i + 1) * numValues);
    }
    // a sketch with entries is not empty, whatever the flag says
    const isEmpty = (flags & FLAG_IS_EMPTY) !== 0 && keys.length === 0;
    const isOrdered = (flags & FLAG_IS_ORDERED) !== 0;
    checkTheta(theta);
    checkEntries(wordsOf(keys), keys.length, theta, isOrdered);
    return new ArrayOfDoublesCompactSketch(numValues, isEmpty, isOrdered, seedHash, theta, keys, summaries);
  }
}

function makeCompactFactory(numValues: number) {
  return (
    isEmpty: boolean,
    isOrdered: boolean,
    seedHash: number,
    theta: bigint,
    keys: BigUint64Array,
    summaries: (Float64Array | undefined)[] | null,
  ): ArrayOfDoublesCompactSketch =>
    ArrayOfDoublesCompactSketch.fromParts(
      numValues,
      isEmpty,
      isOrdered,
      seedHash,
      theta,
      keys,
      summaries ?? [],
    );
}

/** Options of {@link ArrayOfDoublesUnion}. */
export interface ArrayOfDoublesUnionOptions {
  /** log2 of the nominal number of entries K of the union, from 4 to 26 (default 12). */
  lgK?: number;
  /** Number of double values per key, 1 to 255 (default 1). */
  numValues?: number;
  /** Growth factor of the internal hash table (default {@link ResizeFactor.X8}). */
  resizeFactor?: ResizeFactor;
  /** Initial sampling probability, 0 < p <= 1 (default 1). Java unions always use 1. */
  p?: number;
  /** Hash seed (default 9001); must match the seed of every sketch given to the union. */
  seed?: Seed;
}

/**
 * Union of array-of-doubles sketches (C++ `array_of_doubles_union`, Java `ArrayOfDoublesUnion`):
 * the values of keys present in more than one input are summed.
 */
export class ArrayOfDoublesUnion {
  private readonly state: ThetaUnionBase<Float64Array, ArrayOfDoublesCompactSketch>;
  private readonly numValues: number;
  private readonly seed: bigint;
  private readonly seedHash: number;

  /**
   * @throws RangeError for invalid options
   */
  constructor(options: ArrayOfDoublesUnionOptions = {}) {
    const lgK = checkLgK(options.lgK ?? DEFAULT_LG_K);
    const rf = checkResizeFactor(options.resizeFactor ?? DEFAULT_RESIZE_FACTOR);
    const p = checkSamplingProbability(options.p ?? 1);
    this.seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    this.seedHash = computeSeedHash(this.seed);
    this.numValues = checkNumValues(options.numValues ?? 1);
    this.state = new ThetaUnionBase<Float64Array, ArrayOfDoublesCompactSketch>(
      startingSubMultiple(lgK + 1, MIN_LG_ARR, rf),
      lgK,
      rf,
      p,
      startingThetaFromP(p),
      this.seed,
      SUM_HANDLER,
      makeCompactFactory(this.numValues),
    );
  }

  /**
   * Updates the union with a sketch. Empty sketches are ignored.
   * @throws Error if the number of values or the seed hash of a non-empty sketch does not match
   */
  update(sketch: ArrayOfDoublesSketch): void {
    checkSameNumValues(this.numValues, sketch.getNumValues(), 'union');
    this.state.update(sketch);
  }

  /**
   * Produces a copy of the current state of the union as a compact sketch.
   * @param ordered produce an ordered sketch (default true). An unordered result has the same
   *   bytes as the Java result of the same unions.
   */
  getResult(ordered = true): ArrayOfDoublesCompactSketch {
    return this.state.getResult(ordered);
  }

  /** Resets the union to the initial empty state. */
  reset(): void {
    this.state.reset();
  }

  /** True if the union has not been given a non-empty sketch since its creation or reset. */
  isEmpty(): boolean {
    return this.state.isEmpty();
  }

  /** A human-readable summary of the state of the union. */
  toString(): string {
    return this.state.toString('Array of doubles union');
  }

  /** Number of double values per key. */
  getNumValues(): number {
    return this.numValues;
  }

  /**
   * Serializes the state of the union in the Java `ArrayOfDoublesUnion` format (C++ has no
   * equivalent): the union theta followed by the internal sketch as a QuickSelect image.
   */
  serialize(): Uint8Array {
    const gadget = serializeQuickSelect(this.state.getTable(), this.numValues, this.seedHash);
    const w = new ByteWriter(UNION_PREAMBLE_BYTES + gadget.length);
    w.u8(1).u8(SERIAL_VERSION).u8(SKETCH_FAMILY).u8(SKETCH_TYPE_UNION).zeros(4);
    w.u64(this.state.getUnionTheta()).bytes(gadget);
    return w.toBytes();
  }

  /**
   * Deserializes a union serialized in the Java `ArrayOfDoublesUnion` format. Like Java, images
   * written before Java 1.0 (where the union was serialized as its internal sketch) are rejected.
   * @param bytes serialized union
   * @param options the seed that was used to hash the input (default 9001)
   * @throws SketchFormatError if the bytes are truncated or malformed, or the seed hash does not match
   */
  static deserialize(bytes: Uint8Array, options: ArrayOfDoublesDeserializeOptions = {}): ArrayOfDoublesUnion {
    checkOptions(options, 'ArrayOfDoublesUnion.deserialize');
    const r = new ByteReader(bytes);
    r.need(UNION_PREAMBLE_BYTES, 'union preamble');
    r.u8();
    const serialVersion = r.u8();
    const family = r.u8();
    const type = r.u8();
    if (serialVersion !== SERIAL_VERSION) {
      throw new SketchFormatError(
        `serial version mismatch: expected ${SERIAL_VERSION}, actual ${serialVersion}`,
      );
    }
    if (family !== SKETCH_FAMILY)
      throw new SketchFormatError(`sketch family mismatch: expected 9, actual ${family}`);
    if (type !== SKETCH_TYPE_UNION) {
      throw new SketchFormatError(`sketch type mismatch: expected ${SKETCH_TYPE_UNION}, actual ${type}`);
    }
    const unionTheta = r.seek(8).u64();
    if (unionTheta > MAX_THETA) throw new SketchFormatError(`invalid union theta: ${unionTheta}`);
    const s = normalizeSeed(options.seed ?? DEFAULT_SEED);
    const { table, numValues } = deserializeQuickSelect(r, s);
    const union = new ArrayOfDoublesUnion({ numValues, seed: s });
    union.state.restoreState(table, unionTheta);
    return union;
  }
}

/** Options of {@link ArrayOfDoublesIntersection}. */
export interface ArrayOfDoublesIntersectionOptions {
  /** Combines the values of a key present in both sketches (Java `ArrayOfDoublesCombiner`). */
  combiner: (internal: Float64Array, incoming: Float64Array) => Float64Array;
  /** Number of double values per key, 1 to 255 (default 1). */
  numValues?: number;
  /** Hash seed (default 9001). */
  seed?: Seed;
}

/**
 * Intersection of array-of-doubles sketches (C++ `array_of_doubles_intersection`, Java
 * `ArrayOfDoublesIntersection`); the values of common keys are combined with the combiner.
 */
export class ArrayOfDoublesIntersection {
  private readonly state: ThetaIntersectionBase<Float64Array, ArrayOfDoublesCompactSketch>;
  private readonly numValues: number;

  /**
   * @throws TypeError if no combiner is given; RangeError for invalid options
   */
  constructor(options: ArrayOfDoublesIntersectionOptions) {
    if (options === undefined || typeof options.combiner !== 'function') {
      throw new TypeError('a combiner is required');
    }
    this.numValues = checkNumValues(options.numValues ?? 1);
    const combiner = options.combiner;
    this.state = new ThetaIntersectionBase<Float64Array, ArrayOfDoublesCompactSketch>(
      normalizeSeed(options.seed ?? DEFAULT_SEED),
      { copy: copyValues, merge: (internal, incoming) => combiner(internal, incoming) },
      makeCompactFactory(this.numValues),
    );
  }

  /**
   * Updates the intersection with a sketch.
   * @throws Error if the number of values or the seed hash of a non-empty sketch does not match
   */
  update(sketch: ArrayOfDoublesSketch): void {
    checkSameNumValues(this.numValues, sketch.getNumValues(), 'intersection');
    this.state.update(sketch);
  }

  /**
   * Produces a copy of the current state of the intersection.
   * @param ordered produce an ordered sketch (default true)
   * @throws Error if update() was never called
   */
  getResult(ordered = true): ArrayOfDoublesCompactSketch {
    return this.state.getResult(ordered);
  }

  /** True if the state of the intersection is defined (update was called at least once). */
  hasResult(): boolean {
    return this.state.hasResult();
  }
}

/** Options of {@link ArrayOfDoublesANotB}. */
export interface ArrayOfDoublesANotBOptions {
  /** Hash seed (default 9001). */
  seed?: Seed;
}

/**
 * Set difference A and not B of array-of-doubles sketches (C++ `array_of_doubles_a_not_b`,
 * Java `ArrayOfDoublesAnotB`); the result keeps the values of A. B may also be any Tuple or Theta
 * sketch.
 */
export class ArrayOfDoublesANotB {
  private readonly seed: bigint;

  /** @param options the seed of the input sketches */
  constructor(options: ArrayOfDoublesANotBOptions = {}) {
    this.seed = normalizeSeed(options.seed ?? DEFAULT_SEED);
  }

  /**
   * Computes A and not B.
   * @param ordered produce an ordered sketch (default true; the result is ordered anyway if A is)
   * @throws Error if the seed hash of A, or of a non-empty B, does not match
   */
  compute(
    a: ArrayOfDoublesSketch,
    b: TupleSketch<unknown> | ThetaSketch,
    ordered = true,
  ): ArrayOfDoublesCompactSketch {
    const base = new ThetaSetDifferenceBase<Float64Array, ArrayOfDoublesCompactSketch>(
      this.seed,
      SUM_HANDLER,
      makeCompactFactory(a.getNumValues()),
    );
    return base.compute(a, b, ordered);
  }
}
