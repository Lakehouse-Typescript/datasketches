/*
 * Theta constants and builder helpers.
 * Ported from datasketches-cpp theta/include/theta_constants.hpp and theta_helpers.hpp.
 */

import { ResizeFactor } from '../common/resize-factor';

/** Largest theta: signed 64-bit max (2^63 - 1), for compatibility with Java. */
export const MAX_THETA = 0x7fffffffffffffffn;

/** Smallest allowed log2 of the nominal number of entries (K). */
export const MIN_LG_K = 4;

/** Largest allowed log2 of the nominal number of entries (K). */
export const MAX_LG_K = 26;

/** Smallest log2 of the hash table size. */
export const MIN_LG_ARR = 5;

/** Default log2 of the nominal number of entries (K). */
export const DEFAULT_LG_K = 12;

/** Default hash table resize factor. */
export const DEFAULT_RESIZE_FACTOR: ResizeFactor = ResizeFactor.X8;

/** Hash table load factor that triggers a resize (tuned for speed). */
export const RESIZE_THRESHOLD = 0.5;

/** Hash table load factor that triggers a rebuild (15/16). */
export const REBUILD_THRESHOLD = 15.0 / 16.0;

/**
 * Initial theta for a sampling probability p, computed like the reference:
 * `uint64(double(MAX_THETA) * p)` with p as a 32-bit float (avoids the multiplication if p == 1).
 * @internal
 */
export function startingThetaFromP(p: number): bigint {
  if (p < 1) return BigInt(Math.floor(9223372036854775808 * p));
  return MAX_THETA;
}

/**
 * Starting log2 size of a hash table that grows by 2^lgRf up to lgTgt (C++ `starting_sub_multiple`).
 * @internal
 */
export function startingSubMultiple(lgTgt: number, lgMin: number, lgRf: number): number {
  return lgTgt <= lgMin ? lgMin : lgRf === 0 ? lgTgt : ((lgTgt - lgMin) % lgRf) + lgMin;
}

/**
 * Validates and normalizes the sampling probability: the reference stores p as a 32-bit float
 * and requires 0 < p <= 1.
 * @internal
 */
export function checkSamplingProbability(p: number): number {
  if (typeof p !== 'number') throw new TypeError('sampling probability must be a number');
  const p32 = Math.fround(p);
  if (!(p32 > 0 && p32 <= 1)) {
    throw new RangeError(`sampling probability must be between 0 and 1, got ${p}`);
  }
  return p32;
}

/** @internal */
export function checkLgK(lgK: number): number {
  if (!Number.isInteger(lgK)) throw new RangeError(`lgK must be an integer, got ${lgK}`);
  if (lgK < MIN_LG_K) throw new RangeError(`lgK must not be less than ${MIN_LG_K}: ${lgK}`);
  if (lgK > MAX_LG_K) throw new RangeError(`lgK must not be greater than ${MAX_LG_K}: ${lgK}`);
  return lgK;
}

/** @internal */
export function checkResizeFactor(rf: number): ResizeFactor {
  if (rf !== 0 && rf !== 1 && rf !== 2 && rf !== 3) {
    throw new RangeError(`resizeFactor must be one of ResizeFactor.X1/X2/X4/X8 (0..3), got ${rf}`);
  }
  return rf;
}

/**
 * C++ `log2(uint32_t)`: floor(log2(n)) with log2(0) = log2(1) = 0.
 * @internal
 */
export function log2U32(n: number): number {
  n = n >>> 0;
  return n > 1 ? 31 - Math.clz32(n) : 0;
}

/**
 * C++ `lg_size_from_count`: log2 of the smallest power-of-2 table size that holds `n` entries
 * under `loadFactor`, with 32-bit semantics.
 * @internal
 */
export function lgSizeFromCount(n: number, loadFactor: number): number {
  const lg = log2U32(n);
  return lg + (n > Math.trunc(2 ** (lg + 1) * loadFactor) ? 2 : 1);
}

/**
 * C++ `ceiling_power_of_2(uint32_t)` with 32-bit wrap-around (0 maps to 0).
 * @internal
 */
export function ceilingPowerOf2U32(n: number): number {
  n = (n - 1) >>> 0;
  n |= n >>> 1;
  n |= n >>> 2;
  n |= n >>> 4;
  n |= n >>> 8;
  n |= n >>> 16;
  return ((n >>> 0) + 1) % 4294967296;
}

/** Public constants of the Theta family. */
export const ThetaConstants = {
  /** Largest theta: 2^63 - 1 (theta as a fraction is theta64 / 2^63). */
  MAX_THETA,
  /** Smallest allowed lgK. */
  MIN_LG_K,
  /** Largest allowed lgK. */
  MAX_LG_K,
  /** Default lgK. */
  DEFAULT_LG_K,
  /** Smallest log2 of the internal hash table size. */
  MIN_LG_ARR,
} as const;
