/*
 * Compressed Probabilistic Counting (CPC) sketch, by Kevin Lang.
 * Ported from datasketches-cpp cpc/include/cpc_sketch.hpp and cpc_sketch_impl.hpp
 * (Java: CpcSketch.java).
 */

import { checkOptions } from '../common/options';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { formatDouble } from '../common/format';
import { hashDouble, hashValue, type SketchInput } from '../common/hash';
import { computeSeedHash, newHashWords } from '../common/murmur3';
import { DEFAULT_SEED, normalizeSeed, type Seed } from '../common/seed';
import {
  getHipConfidenceLB,
  getHipConfidenceUB,
  getIconConfidenceLB,
  getIconConfidenceUB,
} from './cpc-confidence';
import { compress, newCompressedState, uncompress } from './cpc-compressor';
import { CpcState } from './cpc-state';
import {
  checkLgK,
  CPC_DEFAULT_LG_K,
  CPC_MAX_LG_K,
  CPC_MIN_LG_K,
  type CpcFlavor,
  determineCorrectOffset,
} from './cpc-util';
import { computeIconEstimate } from './icon-estimator';

const SERIAL_VERSION = 1;
const FAMILY_ID = 16;

// flag bits
const IS_COMPRESSED = 1;
const HAS_HIP = 2;
const HAS_TABLE = 3;
const HAS_WINDOW = 4;

// shared hash output buffer (the update path is allocation free)
const HASH = newHashWords();

/*
 * These empirical values for the 99.9th percentile of size in bytes were measured using 100,000
 * trials. The value for each trial is the maximum of 5*16=80 measurements that were equally
 * spaced over values of the quantity C/K between 3.0 and 8.0. This table does not include the
 * worst-case space for the preamble, which is added by the function.
 */
const CPC_EMPIRICAL_SIZE_MAX_LGK = 19;
const CPC_EMPIRICAL_MAX_SIZE_BYTES = [
  24, // lgK = 4
  36, // lgK = 5
  56, // lgK = 6
  100, // lgK = 7
  180, // lgK = 8
  344, // lgK = 9
  660, // lgK = 10
  1292, // lgK = 11
  2540, // lgK = 12
  5020, // lgK = 13
  9968, // lgK = 14
  19836, // lgK = 15
  39532, // lgK = 16
  78880, // lgK = 17
  157516, // lgK = 18
  314656, // lgK = 19
];
const CPC_EMPIRICAL_MAX_SIZE_FACTOR = 0.6; // 0.6 = 4.8 / 8.0
const CPC_MAX_PREAMBLE_SIZE_BYTES = 40;

/** Options of {@link CpcSketch.deserialize}. */
export interface CpcDeserializeOptions {
  /** The seed the sketch was built with. Default {@link DEFAULT_SEED}. */
  seed?: Seed;
}

/** Options of {@link CpcSketch}. */
export interface CpcSketchOptions {
  /**
   * log2 of K, the number of rows of the sketch's bit matrix: 4 to 26, default 11.
   * The relative standard error is about 0.6 / sqrt(K) (0.67 / sqrt(K) after merging).
   */
  lgK?: number;
  /** Hash seed; sketches must use the same seed to be merged. Default {@link DEFAULT_SEED}. */
  seed?: Seed;
}

function getPreambleInts(numCoupons: number, hasHip: boolean, hasTable: boolean, hasWindow: boolean): number {
  let preambleInts = 2;
  if (numCoupons > 0) {
    preambleInts += 1; // number of coupons
    if (hasHip) preambleInts += 4; // HIP
    if (hasTable) {
      preambleInts += 1; // table data length
      // number of values (if there is no window it is the same as number of coupons)
      if (hasWindow) preambleInts += 1;
    }
    if (hasWindow) preambleInts += 1; // window length
  }
  return preambleInts;
}

function checkKappa(kappa: number): void {
  if (kappa !== 1 && kappa !== 2 && kappa !== 3) throw new RangeError(`kappa must be 1, 2 or 3: ${kappa}`);
}

/**
 * Compressed Probabilistic Counting sketch: estimates the number of distinct items in a stream.
 *
 * CPC sketches are about 40% smaller than HLL sketches of the same accuracy when serialized,
 * and are binary compatible with the Apache DataSketches C++, Java and Python libraries: images
 * are byte-identical to those of C++ (and Python) for the same input, with identical estimates.
 *
 * Java compatibility: images are also identical to Java's, with two exceptions where Java and C++
 * themselves differ, and in both this port behaves like C++:
 * - PINNED and SLIDING sketches whose compression table differs between the two libraries: C++
 *   selects it with 32-bit arithmetic that wraps around, Java with 64-bit arithmetic. This
 *   happens only with large sketches: lgK >= 21 (most PINNED and SLIDING sketches), lgK 20 with
 *   at least 4,294,968 coupons, lgK 19 beyond ~10^8 distinct items. Such Java images are rejected
 *   by {@link CpcSketch.deserialize} (SketchFormatError, like C++), and Java silently decodes such
 *   images of this library into a corrupt sketch (its `validate()` returns false). Estimates and
 *   bounds of the sketches themselves are the same in both libraries.
 * - The result of a union of empty sketches: Java writes the "merged" flavor (no HIP flag), C++
 *   and this port a fresh empty sketch. Both read either image.
 *
 * @example
 * ```ts
 * const sketch = new CpcSketch({ lgK: 11 });
 * for (let i = 0; i < 100000; i++) sketch.update(i);
 * sketch.getEstimate(); // ~100000
 * const bytes = sketch.serialize();
 * const copy = CpcSketch.deserialize(bytes);
 * ```
 */
export class CpcSketch {
  /** @internal */
  readonly state: CpcState;

  /**
   * Creates an empty sketch.
   * @throws RangeError if lgK is not an integer in [4, 26] or the seed is invalid
   */
  constructor(options: CpcSketchOptions = {}) {
    const lgK = options.lgK ?? CPC_DEFAULT_LG_K;
    checkLgK(lgK);
    this.state = new CpcState(lgK, normalizeSeed(options.seed ?? DEFAULT_SEED));
  }

  /** @internal Wraps an internal state without copying it. */
  static fromState(state: CpcState): CpcSketch {
    const sketch = Object.create(CpcSketch.prototype) as { state: CpcState };
    sketch.state = state;
    return sketch as CpcSketch;
  }

  /** Smallest supported lgK (4). */
  static readonly MIN_LG_K = CPC_MIN_LG_K;
  /** Largest supported lgK (26). */
  static readonly MAX_LG_K = CPC_MAX_LG_K;
  /** Default lgK (11). */
  static readonly DEFAULT_LG_K = CPC_DEFAULT_LG_K;

  /** log2 of K, the configured size of the sketch. */
  getLgK(): number {
    return this.state.lgK;
  }

  /** True if the sketch has not seen any (non-empty) item. */
  isEmpty(): boolean {
    return this.state.numCoupons === 0;
  }

  /**
   * Estimate of the number of distinct items seen. Uses the HIP estimator for sketches that were
   * built directly from a stream, and the ICON estimator for sketches produced by a union.
   */
  getEstimate(): number {
    const s = this.state;
    if (!s.wasMerged) return s.hipEstAccum;
    return computeIconEstimate(s.lgK, s.numCoupons);
  }

  /**
   * Approximate lower bound of the number of distinct items.
   * @param kappa the number of standard deviations: 1, 2 or 3 (about 68.3%, 95.4% and 99.7% confidence)
   * @throws RangeError if kappa is not 1, 2 or 3
   */
  getLowerBound(kappa: number): number {
    checkKappa(kappa);
    const s = this.state;
    if (!s.wasMerged) return getHipConfidenceLB(s.lgK, s.numCoupons, s.hipEstAccum, kappa);
    return getIconConfidenceLB(s.lgK, s.numCoupons, kappa);
  }

  /**
   * Approximate upper bound of the number of distinct items.
   * @param kappa the number of standard deviations: 1, 2 or 3 (about 68.3%, 95.4% and 99.7% confidence)
   * @throws RangeError if kappa is not 1, 2 or 3
   */
  getUpperBound(kappa: number): number {
    checkKappa(kappa);
    const s = this.state;
    if (!s.wasMerged) return getHipConfidenceUB(s.lgK, s.numCoupons, s.hipEstAccum, kappa);
    return getIconConfidenceUB(s.lgK, s.numCoupons, kappa);
  }

  /**
   * Presents an item to the sketch. Integers (safe-integer numbers and bigints) are hashed as
   * int64, other numbers as doubles, strings as UTF-8 and byte arrays as raw bytes, exactly like
   * the corresponding `update` overloads of the C++/Java/Python libraries.
   * Empty strings and empty arrays are ignored.
   * @throws TypeError for unsupported value types
   */
  update(value: SketchInput): void {
    const s = this.state;
    if (!hashValue(value, s.seedHi, s.seedLo, HASH)) return;
    s.rowColUpdate(rowColFromHash(s.lgK));
  }

  /**
   * Presents a number to the sketch as a 64-bit double (C++ `update(double)`, Java
   * `update(double)`), even if it is integral. -0.0 is treated as 0.0 and all NaNs are equal.
   */
  updateDouble(value: number): void {
    const s = this.state;
    hashDouble(value, s.seedHi, s.seedLo, HASH);
    s.rowColUpdate(rowColFromHash(s.lgK));
  }

  /** The current flavor of the sketch (see {@link CpcFlavor}). */
  getFlavor(): CpcFlavor {
    return this.state.flavor;
  }

  /** A deep copy of this sketch. */
  copy(): CpcSketch {
    return CpcSketch.fromState(this.state.copy());
  }

  /**
   * Checks that the number of coupons matches the bit matrix; this catches some forms of
   * corruption of serialized images.
   */
  validate(): boolean {
    return this.state.countBitsInBitMatrix() === this.state.numCoupons;
  }

  /** A human-readable summary of the sketch (the same text as the C++ `to_string`). */
  toString(): string {
    const s = this.state;
    const lines = [
      '### CPC sketch summary:',
      `   lg_k           : ${s.lgK}`,
      `   seed hash      : ${s.seedHash.toString(16)}`,
      `   C              : ${s.numCoupons}`,
      `   flavor         : ${s.flavor}`,
      `   merged         : ${s.wasMerged ? 'true' : 'false'}`,
    ];
    if (!s.wasMerged) {
      lines.push(`   HIP estimate   : ${formatDouble(s.hipEstAccum)}`);
      lines.push(`   kxp            : ${formatDouble(s.kxp)}`);
    }
    lines.push(`   interesting col: ${s.firstInterestingColumn}`);
    lines.push(`   table entries  : ${s.surprisingValueTable.numItems}`);
    lines.push(`   window         : ${s.window.length === 0 ? 'not ' : ''}allocated`);
    if (s.window.length > 0) lines.push(`   window offset  : ${s.windowOffset}`);
    lines.push('### End sketch summary');
    return lines.join('\n') + '\n';
  }

  /**
   * The exact size in bytes of the image {@link CpcSketch.serialize} produces. The size depends
   * on the compressed data, so this runs the compressor (but writes no bytes).
   * @throws Error in the rare states that cannot be serialized (see {@link CpcSketch.serialize})
   */
  getSerializedSizeBytes(): number {
    const s = this.state;
    if (s.numCoupons === 0) return 8;
    const compressed = compress(s);
    const preambleInts = getPreambleInts(
      s.numCoupons,
      !s.wasMerged,
      compressed.tableData !== null,
      compressed.windowData !== null,
    );
    return (preambleInts + compressed.tableDataWords + compressed.windowDataWords) * 4;
  }

  /**
   * Serializes the sketch in the compressed format shared with C++, Java and Python. The bytes
   * are identical to those of the C++ library for the same input.
   * @throws Error for a SLIDING sketch with lgK >= 20 whose number of coupons makes the C++
   *   reference pick a mid-range compression table (its pseudo-phase arithmetic overflows 32 bits,
   *   e.g. lgK 20 with about 4.3 to 4.8 million coupons); the C++ library fails the same way, so
   *   no image readable by it exists for such a state.
   */
  serialize(): Uint8Array {
    const s = this.state;
    const compressed = compress(s);
    const hasHip = !s.wasMerged;
    const hasTable = compressed.tableData !== null;
    const hasWindow = compressed.windowData !== null;
    const preambleInts = getPreambleInts(s.numCoupons, hasHip, hasTable, hasWindow);
    const size = (preambleInts + compressed.tableDataWords + compressed.windowDataWords) * 4;
    const w = new ByteWriter(size);
    w.u8(preambleInts);
    w.u8(SERIAL_VERSION);
    w.u8(FAMILY_ID);
    w.u8(s.lgK);
    w.u8(s.firstInterestingColumn);
    w.u8(
      (1 << IS_COMPRESSED) |
        (hasHip ? 1 << HAS_HIP : 0) |
        (hasTable ? 1 << HAS_TABLE : 0) |
        (hasWindow ? 1 << HAS_WINDOW : 0),
    );
    w.u16(s.seedHash);
    if (s.numCoupons > 0) {
      w.u32(s.numCoupons);
      if (hasTable && hasWindow) {
        // if there is no window it is the same as number of coupons
        w.u32(compressed.tableNumEntries);
        // HIP values can be in two different places in the sequence of fields
        // this is the first HIP decision point
        if (hasHip) w.f64(s.kxp).f64(s.hipEstAccum);
      }
      if (hasTable) w.u32(compressed.tableDataWords);
      if (hasWindow) w.u32(compressed.windowDataWords);
      // this is the second HIP decision point
      if (hasHip && !(hasTable && hasWindow)) w.f64(s.kxp).f64(s.hipEstAccum);
      if (hasWindow) writeWords(w, compressed.windowData!, compressed.windowDataWords);
      if (hasTable) writeWords(w, compressed.tableData!, compressed.tableDataWords);
    }
    if (w.position !== size) throw new Error('serialized size mismatch');
    return w.toBytes();
  }

  /**
   * Deserializes a sketch serialized by this library or by the C++, Java or Python libraries.
   * @param bytes the serialized image (exactly; trailing bytes are rejected like in C++)
   * @param options the seed the sketch was built with (default {@link DEFAULT_SEED})
   * @throws SketchFormatError if the image is truncated or corrupt (including a number of
   *   coupons that disagrees with the compressed data, which C++ only detects in `validate()`),
   *   is a large Java image that the C++ library cannot read either (see the class documentation),
   *   or was built with a different seed
   * @throws RangeError if the seed option is invalid
   */
  static deserialize(bytes: Uint8Array, options: CpcDeserializeOptions = {}): CpcSketch {
    checkOptions(options, 'CpcSketch.deserialize');
    const normalizedSeed = normalizeSeed(options.seed ?? DEFAULT_SEED);
    const r = new ByteReader(bytes);
    r.need(8, 'preamble');
    const preambleInts = r.u8();
    const serialVersion = r.u8();
    const familyId = r.u8();
    const lgK = r.u8();
    const firstInterestingColumn = r.u8();
    const flags = r.u8();
    const seedHash = r.u16();
    if (serialVersion !== SERIAL_VERSION) {
      throw new SketchFormatError(
        `Possible corruption: serial version: expected ${SERIAL_VERSION}, got ${serialVersion}`,
      );
    }
    if (familyId !== FAMILY_ID) {
      throw new SketchFormatError(`Possible corruption: family: expected ${FAMILY_ID}, got ${familyId}`);
    }
    if (lgK < CPC_MIN_LG_K || lgK > CPC_MAX_LG_K) {
      throw new SketchFormatError(
        `Possible corruption: lgK must be >= ${CPC_MIN_LG_K} and <= ${CPC_MAX_LG_K}: ${lgK}`,
      );
    }
    const hasHip = (flags & (1 << HAS_HIP)) !== 0;
    const hasTable = (flags & (1 << HAS_TABLE)) !== 0;
    const hasWindow = (flags & (1 << HAS_WINDOW)) !== 0;
    if (bytes.length < preambleInts * 4) {
      throw new SketchFormatError(`insufficient bytes for ${preambleInts} preamble ints: ${bytes.length}`);
    }
    const compressed = newCompressedState();
    let numCoupons = 0;
    let kxp = 2 ** lgK;
    let hipEstAccum = 0;
    if (hasTable || hasWindow) {
      numCoupons = r.u32();
      if (hasTable && hasWindow) {
        compressed.tableNumEntries = r.u32();
        if (hasHip) {
          kxp = r.f64();
          hipEstAccum = r.f64();
        }
      }
      if (hasTable) compressed.tableDataWords = r.u32();
      if (hasWindow) compressed.windowDataWords = r.u32();
      if (hasHip && !(hasTable && hasWindow)) {
        kxp = r.f64();
        hipEstAccum = r.f64();
      }
      if (hasWindow) compressed.windowData = readWords(r, compressed.windowDataWords);
      if (hasTable) compressed.tableData = readWords(r, compressed.tableDataWords);
      if (!hasWindow) compressed.tableNumEntries = numCoupons;
    }
    if (r.remaining !== 0)
      throw new SketchFormatError(`deserialized size mismatch: ${r.remaining} extra bytes`);

    const expectedPreambleInts = getPreambleInts(numCoupons, hasHip, hasTable, hasWindow);
    if (preambleInts !== expectedPreambleInts) {
      throw new SketchFormatError(
        `Possible corruption: preamble ints: expected ${expectedPreambleInts}, got ${preambleInts}`,
      );
    }
    const expectedSeedHash = computeSeedHash(normalizedSeed);
    if (seedHash !== expectedSeedHash) {
      throw new SketchFormatError(`Incompatible seed hashes: ${seedHash}, ${expectedSeedHash}`);
    }
    // at most one coupon per bit of the k x 64 bit matrix, and surprising values are a subset of coupons
    if (numCoupons > 2 ** lgK * 64) {
      throw new SketchFormatError(
        `Possible corruption: num_coupons ${numCoupons} exceeds the capacity for lg_k ${lgK}`,
      );
    }
    if (compressed.tableNumEntries > numCoupons) {
      throw new SketchFormatError(
        `Possible corruption: table entries ${compressed.tableNumEntries} exceed num_coupons ${numCoupons}`,
      );
    }
    if (firstInterestingColumn > determineCorrectOffset(lgK, numCoupons)) {
      throw new SketchFormatError(`Possible corruption: first interesting column ${firstInterestingColumn}`);
    }
    const uncompressed = uncompress(compressed, lgK, numCoupons);
    const state = CpcState.fromParts(
      lgK,
      numCoupons,
      firstInterestingColumn,
      uncompressed.table,
      uncompressed.window,
      hasHip,
      kxp,
      hipEstAccum,
      normalizedSeed,
      expectedSeedHash,
    );
    // Unlike C++ (which leaves this to validate()), reject images whose coupon count disagrees
    // with the decoded window and surprising values: the flavor implied by the count would not
    // match the data, and later merges would fail. Every image C++ or Java writes satisfies this.
    const decodedCoupons = state.countBitsInBitMatrix();
    if (decodedCoupons !== numCoupons) {
      throw new SketchFormatError(
        `Possible corruption: num_coupons ${numCoupons} but the compressed data hold ${decodedCoupons} coupons`,
      );
    }
    return CpcSketch.fromState(state);
  }

  /**
   * Upper bound of the serialized size of a sketch with the given lgK (an empirical 99.9th
   * percentile for lgK <= 19).
   * @throws RangeError if lgK is out of range
   */
  static getMaxSerializedSizeBytes(lgK: number): number {
    checkLgK(lgK);
    if (lgK <= CPC_EMPIRICAL_SIZE_MAX_LGK) {
      return CPC_EMPIRICAL_MAX_SIZE_BYTES[lgK - CPC_MIN_LG_K]! + CPC_MAX_PREAMBLE_SIZE_BYTES;
    }
    const k = 2 ** lgK;
    return Math.trunc(CPC_EMPIRICAL_MAX_SIZE_FACTOR * k) + CPC_MAX_PREAMBLE_SIZE_BYTES;
  }
}

/** Maps the hash in HASH to a row/column pair (C++ `row_col_from_two_hashes`). */
function rowColFromHash(lgK: number): number {
  // col = number of leading zeros of the second 64-bit half, clipped to 63
  const h2Hi = HASH[3]!;
  let col = h2Hi !== 0 ? Math.clz32(h2Hi) : 32 + Math.clz32(HASH[2]!);
  if (col > 63) col = 63; // clip so that 0 <= col <= 63
  const row = HASH[0]! & ((1 << lgK) - 1);
  let rowCol = ((row << 6) | col) >>> 0;
  // To avoid the hash table's "empty" value, we change the row of the following pair.
  // This case is extremely unlikely, but we might as well handle it.
  if (rowCol === 0xffffffff) rowCol = (rowCol ^ (1 << 6)) >>> 0;
  return rowCol;
}

function writeWords(w: ByteWriter, words: Uint32Array, n: number): void {
  for (let i = 0; i < n; i++) w.u32(words[i]!);
}

function readWords(r: ByteReader, n: number): Uint32Array {
  r.need(n * 4, 'compressed data');
  const words = new Uint32Array(n);
  for (let i = 0; i < n; i++) words[i] = r.u32();
  return words;
}
