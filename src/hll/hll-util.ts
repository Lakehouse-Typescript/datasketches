/*
 * Constants and helpers of the HLL sketch family.
 * Ported from datasketches-cpp hll/include/HllUtil.hpp and RelativeErrorTables-internal.hpp
 * (Java: org.apache.datasketches.hll.HllUtil, PreambleUtil, RelativeErrorTables).
 */

import { SketchFormatError } from '../common/byte-io';
import { ctz32, invPow2 } from '../common/bits';
import { HIP_LB, HIP_UB, NON_HIP_LB, NON_HIP_UB } from './tables';

/**
 * Target representation of the HLL registers. All three types produce identical estimates for
 * the same input and lgConfigK; they differ in register width, speed and memory footprint.
 *
 * - `HLL_4`: 4 bits per register plus a small exception table (most compact, the default).
 * - `HLL_6`: 6 bits per register (fixed size).
 * - `HLL_8`: 8 bits per register (fastest, fixed size).
 */
export const TgtHllType = { HLL_4: 0, HLL_6: 1, HLL_8: 2 } as const;
/** One of {@link TgtHllType}'s values. */
export type TgtHllType = (typeof TgtHllType)[keyof typeof TgtHllType];

/** Current internal representation of an HLL sketch (warm-up LIST and SET modes, then HLL). */
export const HllMode = { LIST: 0, SET: 1, HLL: 2 } as const;
/** One of {@link HllMode}'s values. */
export type HllMode = (typeof HllMode)[keyof typeof HllMode];

// preamble
export const SER_VER = 1;
export const FAMILY_ID = 7;

export const EMPTY_FLAG_MASK = 4;
export const COMPACT_FLAG_MASK = 8;
export const OUT_OF_ORDER_FLAG_MASK = 16;
/**
 * Bit 32 of the flags byte is reserved: it was formerly the C++ "full size" flag while Java uses
 * it as the union rebuild flag. It is never written and ignored when read.
 */
export const RESERVED_FLAG_MASK_32 = 32;

export const PREAMBLE_INTS_BYTE = 0;
export const SER_VER_BYTE = 1;
export const FAMILY_BYTE = 2;
export const LG_K_BYTE = 3;
export const LG_ARR_BYTE = 4;
export const FLAGS_BYTE = 5;
export const LIST_COUNT_BYTE = 6;
export const HLL_CUR_MIN_BYTE = 6;
export const MODE_BYTE = 7;

export const LIST_INT_ARR_START = 8;
export const LIST_PREINTS = 2;
export const HASH_SET_COUNT_INT = 8;
export const HASH_SET_INT_ARR_START = 12;
export const HASH_SET_PREINTS = 3;
export const HLL_PREINTS = 10;
export const HLL_BYTE_ARR_START = 40;
export const HIP_ACCUM_DOUBLE = 8;
export const KXQ0_DOUBLE = 16;
export const KXQ1_DOUBLE = 24;
export const CUR_MIN_COUNT_INT = 32;
export const AUX_COUNT_INT = 36;

export const EMPTY_SKETCH_SIZE_BYTES = 8;

export const KEY_BITS_26 = 26;
export const VAL_BITS_6 = 6;
export const KEY_MASK_26 = (1 << KEY_BITS_26) - 1;
export const VAL_MASK_6 = (1 << VAL_BITS_6) - 1;
export const EMPTY = 0;
export const MIN_LOG_K = 4;
export const MAX_LOG_K = 21;

export const HLL_HIP_RSE_FACTOR = 0.8325546111576977; // sqrt(ln(2))
export const HLL_NON_HIP_RSE_FACTOR = 1.0389617614136892; // sqrt((3 * ln(2)) - 1)
export const COUPON_RSE_FACTOR = 0.409; // at transition point not the asymptote
export const COUPON_RSE = COUPON_RSE_FACTOR / (1 << 13);

export const LG_INIT_LIST_SIZE = 3;
export const LG_INIT_SET_SIZE = 5;
export const RESIZE_NUMER = 3;
export const RESIZE_DENOM = 4;

export const LO_NIBBLE_MASK = 0x0f;
export const HI_NIBBLE_MASK = 0xf0;
export const AUX_TOKEN = 0xf;

/** Log2 table sizes for exceptions based on lgK from 0 to 26 (only 4 to 21 are used). */
export const LG_AUX_ARR_INTS: readonly number[] = [
  0, 2, 2, 2, 2, 2, 2, 3, 3, 3, // 0 - 9
  4, 4, 5, 5, 6, 7, 8, 9, 10, 11, // 10 - 19
  12, 13, 14, 15, 16, 17, 18, // 20 - 26
]; // prettier-ignore

/** INV_POW2[i] = 2^-i exactly, for register values 0..255. */
export const INV_POW2 = (() => {
  const t = new Float64Array(256);
  for (let i = 0; i < 256; i++) t[i] = invPow2(i);
  return t;
})();

/** Packs a slot number and register value into a coupon / pair (unsigned 32-bit). */
export function pair(slotNo: number, value: number): number {
  return ((value << KEY_BITS_26) | (slotNo & KEY_MASK_26)) >>> 0;
}

/** Low 26 bits (the address) of a coupon. */
export function getLow26(coupon: number): number {
  return coupon & KEY_MASK_26;
}

/** High 6 bits (the register value) of a coupon. */
export function getValue(coupon: number): number {
  return coupon >>> KEY_BITS_26;
}

/**
 * Coupon of a 128-bit hash given as `[h1Lo, h1Hi, h2Lo, h2Hi]`: the low 26 bits of h1 are the
 * address, the value is one plus the number of leading zeros of h2 (capped at 63).
 */
export function couponOf(hash: Uint32Array): number {
  const addr26 = hash[0]! & KEY_MASK_26;
  const hi = hash[3]!;
  const lz = hi !== 0 ? Math.clz32(hi) : 32 + Math.clz32(hash[2]!);
  const value = (lz > 62 ? 62 : lz) + 1;
  return ((value << KEY_BITS_26) | addr26) >>> 0;
}

/**
 * Validates lgConfigK.
 * @throws RangeError if lgK is not an integer in [4, 21]
 */
export function checkLgK(lgK: number, what = 'lgConfigK'): number {
  if (!Number.isInteger(lgK) || lgK < MIN_LOG_K || lgK > MAX_LOG_K) {
    throw new RangeError(
      `Invalid value of ${what}: ${lgK}; must be an integer in [${MIN_LOG_K}, ${MAX_LOG_K}]`,
    );
  }
  return lgK;
}

/**
 * Validates the number of standard deviations of a bound.
 * @throws RangeError if numStdDev is not 1, 2 or 3
 */
export function checkNumStdDev(numStdDev: number): void {
  if (numStdDev !== 1 && numStdDev !== 2 && numStdDev !== 3) {
    throw new RangeError(`NumStdDev may not be less than 1 or greater than 3: ${numStdDev}`);
  }
}

/**
 * Validates a target HLL type.
 * @throws RangeError for values other than HLL_4, HLL_6, HLL_8
 */
export function checkTgtHllType(type: number): TgtHllType {
  if (type !== TgtHllType.HLL_4 && type !== TgtHllType.HLL_6 && type !== TgtHllType.HLL_8) {
    throw new RangeError(`Invalid target HLL type: ${type}`);
  }
  return type;
}

/** log2 of n for a power of two n > 0. */
export function simpleIntLog2(n: number): number {
  if (n === 0) throw new Error('cannot take log of 0');
  return ctz32(n);
}

/** C++ `ceiling_power_of_2(uint32_t)`, including its wrap-around (0 maps to 0). */
function ceilingPowerOf2U32(n: number): number {
  n = (n - 1) >>> 0;
  n |= n >>> 1;
  n |= n >>> 2;
  n |= n >>> 4;
  n |= n >>> 8;
  n |= n >>> 16;
  return (n + 1) >>> 0;
}

/**
 * Computes the lgArrInts of a coupon hash set or aux hash map from its count, if missing.
 * @throws Error for a count of zero (the C++ reference cannot take the log of 0 either)
 */
export function computeLgArrInts(mode: HllMode, count: number, lgConfigK: number): number {
  if (mode === HllMode.LIST) return LG_INIT_LIST_SIZE;
  let ceilPwr2 = ceilingPowerOf2U32(count);
  if ((RESIZE_DENOM * count) >>> 0 > (RESIZE_NUMER * ceilPwr2) >>> 0) ceilPwr2 = (ceilPwr2 << 1) >>> 0;
  if (mode === HllMode.SET) return Math.max(LG_INIT_SET_SIZE, simpleIntLog2(ceilPwr2));
  // only used for HLL_4
  return Math.max(LG_AUX_ARR_INTS[lgConfigK]!, simpleIntLog2(ceilPwr2));
}

/** Relative error from the RelativeErrorTables (lgK 4..12). */
export function tableRelErr(upperBound: boolean, oooFlag: boolean, lgK: number, stdDev: number): number {
  const idx = (lgK - 4) * 3 + (stdDev - 1);
  const sw = (oooFlag ? 2 : 0) | (upperBound ? 1 : 0);
  switch (sw) {
    case 0:
      return HIP_LB[idx]!;
    case 1:
      return HIP_UB[idx]!;
    case 2:
      return NON_HIP_LB[idx]!;
    default:
      return NON_HIP_UB[idx]!;
  }
}

/**
 * Approximate relative error of the bounds (C++ `HllUtil::getRelErr`).
 * @throws RangeError for invalid lgConfigK or numStdDev
 */
export function getRelErr(
  upperBound: boolean,
  unioned: boolean,
  lgConfigK: number,
  numStdDev: number,
): number {
  checkLgK(lgConfigK);
  checkNumStdDev(numStdDev);
  if (lgConfigK > 12) {
    const rseFactor = unioned ? HLL_NON_HIP_RSE_FACTOR : HLL_HIP_RSE_FACTOR;
    const configK = 1 << lgConfigK;
    return ((upperBound ? -1 : 1) * (numStdDev * rseFactor)) / Math.sqrt(configK);
  }
  return tableRelErr(upperBound, unioned, lgConfigK, numStdDev);
}

/** C++ `fmax`: the maximum, ignoring a NaN argument. */
export function fmax(a: number, b: number): number {
  if (a !== a) return b;
  if (b !== b) return a;
  return a > b ? a : b;
}

/** Extracts the target type from a mode byte. */
export function extractTgtHllType(modeByte: number): TgtHllType {
  const t = (modeByte >>> 2) & 3;
  if (t === 3) throw new SketchFormatError('Invalid target HLL type');
  return t as TgtHllType;
}

/** Extracts the current mode from a mode byte. */
export function extractCurMode(modeByte: number): HllMode {
  const m = modeByte & 3;
  if (m === 3) throw new SketchFormatError('Invalid current sketch mode');
  return m as HllMode;
}

/** Validates the lgConfigK of a serialized image. */
export function checkSerializedLgK(lgK: number): number {
  if (lgK < MIN_LOG_K || lgK > MAX_LOG_K) {
    throw new SketchFormatError(`Invalid lgConfigK in serialized sketch: ${lgK}`);
  }
  return lgK;
}

/** Name of a target type. */
export function tgtHllTypeName(type: TgtHllType): string {
  return type === TgtHllType.HLL_4 ? 'HLL_4' : type === TgtHllType.HLL_6 ? 'HLL_6' : 'HLL_8';
}

/** Name of a mode. */
export function modeName(mode: HllMode): string {
  return mode === HllMode.LIST ? 'LIST' : mode === HllMode.SET ? 'SET' : 'HLL';
}
