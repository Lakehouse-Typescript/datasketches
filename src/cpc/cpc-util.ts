/*
 * Shared constants and helpers of the CPC sketch.
 * Ported from datasketches-cpp cpc/include/cpc_common.hpp, cpc_util.hpp and parts of
 * cpc_sketch_impl.hpp (flavor / window offset logic); see also Java CpcUtil.java.
 *
 * Bit matrices (K rows of 64 bits) are stored as a Uint32Array of 2K words:
 * row i occupies [2i] (bits 0..31) and [2i + 1] (bits 32..63).
 */

import { popcount32 } from '../common/bits';

/** Smallest supported log2 of K. */
export const CPC_MIN_LG_K = 4;
/** Largest supported log2 of K. */
export const CPC_MAX_LG_K = 26;
/** Default log2 of K. */
export const CPC_DEFAULT_LG_K = 11;

/** Marker of an empty slot in the u32 hash table (C++ UINT32_MAX). */
export const EMPTY_SLOT = 0xffffffff;

/**
 * Flavors of a CPC sketch. Except for brief transitional moments a sketch's flavor is
 * determined by its number of coupons C relative to K:
 *
 * - `EMPTY`:   C = 0
 * - `SPARSE`:  1 <= C < 3K/32
 * - `HYBRID`:  3K/32 <= C < K/2
 * - `PINNED`:  K/2 <= C < 27K/8
 * - `SLIDING`: 27K/8 <= C
 */
export const CpcFlavor = {
  EMPTY: 0,
  SPARSE: 1,
  HYBRID: 2,
  PINNED: 3,
  SLIDING: 4,
} as const;

/** One of the {@link CpcFlavor} values. */
export type CpcFlavor = (typeof CpcFlavor)[keyof typeof CpcFlavor];

/** Throws a RangeError unless 4 <= lgK <= 26. */
export function checkLgK(lgK: number): void {
  if (!Number.isInteger(lgK) || lgK < CPC_MIN_LG_K || lgK > CPC_MAX_LG_K) {
    throw new RangeError(`lgK must be an integer >= ${CPC_MIN_LG_K} and <= ${CPC_MAX_LG_K}: ${lgK}`);
  }
}

/** The flavor implied by `c` coupons for the given lgK (C++ `determine_flavor`). */
export function determineFlavor(lgK: number, c: number): CpcFlavor {
  const k = 2 ** lgK;
  if (c === 0) return CpcFlavor.EMPTY; //       0  == C <    1
  if (c * 32 < 3 * k) return CpcFlavor.SPARSE; //  1  <= C <   3K/32
  if (c * 2 < k) return CpcFlavor.HYBRID; //    3K/32 <= C <   K/2
  if (c * 8 < 27 * k) return CpcFlavor.PINNED; //  K/2 <= C < 27K/8
  return CpcFlavor.SLIDING; //                 27K/8 <= C
}

/** The window offset implied by `c` coupons: max(0, floor((8C - 19K) / 8K)). */
export function determineCorrectOffset(lgK: number, c: number): number {
  const k = 2 ** lgK;
  const tmp = c * 8 - 19 * k;
  if (tmp < 0) return 0;
  return Math.floor(tmp / 2 ** (lgK + 3));
}

/** ceil(x / y) for non-negative integers. */
export function divideLongsRoundingUp(x: number, y: number): number {
  if (y === 0) throw new RangeError('divideLongsRoundingUp: bad argument');
  const quotient = Math.floor(x / y);
  return quotient * y === x ? quotient : quotient + 1;
}

/** floor(log2(x)) for an integer x >= 1. */
export function floorLog2OfLong(x: number): number {
  if (x < 1) throw new RangeError('floorLog2OfLong: bad argument');
  let p = 0;
  let y = 1;
  while (true) {
    if (y === x) return p;
    if (y > x) return p - 1;
    p += 1;
    y *= 2;
  }
}

/** Number of trailing zeros of a byte value; 8 for zero (C++ `byte_trailing_zeros_table`). */
export const BYTE_TRAILING_ZEROS_TABLE: Uint8Array = (() => {
  const t = new Uint8Array(256);
  t[0] = 8;
  for (let b = 1; b < 256; b++) t[b] = 31 - Math.clz32(b & -b);
  return t;
})();

/** Number of trailing zeros of a 64-bit (hi, lo) value; 64 for zero. */
export function ctz64Words(lo: number, hi: number): number {
  if (lo !== 0) return 31 - Math.clz32(lo & -lo);
  if (hi !== 0) return 63 - Math.clz32(hi & -hi);
  return 64;
}

/** Total number of bits set in the first `k` rows of a bit matrix. */
export function countBitsSetInMatrix(matrix: Uint32Array, k: number): number {
  let total = 0;
  const n = 2 * k;
  for (let i = 0; i < n; i++) total += popcount32(matrix[i]!);
  return total;
}
