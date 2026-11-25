/* Bit-twiddling and small numeric helpers shared by the sketches. */

/** Number of leading zeros in a 64-bit value given as unsigned 32-bit halves. */
export function clz64(hi: number, lo: number): number {
  return hi !== 0 ? Math.clz32(hi) : 32 + Math.clz32(lo);
}

/** Number of trailing zeros in an unsigned 32-bit value (32 for zero). */
export function ctz32(x: number): number {
  x = x >>> 0;
  if (x === 0) return 32;
  return 31 - Math.clz32(x & -x);
}

/** Number of trailing zeros in a 64-bit value given as unsigned 32-bit halves (64 for zero). */
export function ctz64(hi: number, lo: number): number {
  return lo !== 0 ? ctz32(lo) : 32 + ctz32(hi);
}

/** Number of leading zeros in a 64-bit bigint value (taken modulo 2^64). */
export function clz64Big(v: bigint): number {
  v = BigInt.asUintN(64, v);
  const hi = Number(v >> 32n);
  return hi !== 0 ? Math.clz32(hi) : 32 + Math.clz32(Number(v & 0xffffffffn));
}

/** Number of trailing zeros in a 64-bit bigint value (64 for zero). */
export function ctz64Big(v: bigint): number {
  v = BigInt.asUintN(64, v);
  const lo = Number(v & 0xffffffffn);
  return lo !== 0 ? ctz32(lo) : 32 + ctz32(Number(v >> 32n));
}

/** Population count of an unsigned 32-bit value. */
export function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  x = (x + (x >>> 4)) & 0x0f0f0f0f;
  return Math.imul(x, 0x01010101) >>> 24;
}

/** floor(log2(n)) for n >= 1; returns 0 for n <= 1 (matches C++ `log2(uint32_t)`). */
export function log2Floor(n: number): number {
  if (n <= 1) return 0;
  if (n <= 0xffffffff) return 31 - Math.clz32(n >>> 0);
  return Math.floor(Math.log2(n));
}

/** True if n is a positive integral power of two. */
export function isPowerOf2(n: number): boolean {
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n <= 0xffffffff) return (n & (n - 1)) === 0;
  return Number.isInteger(Math.log2(n));
}

/** Smallest power of two >= n, for n <= 2^31. Returns 1 for n <= 1. */
export function ceilingPowerOf2(n: number): number {
  if (n <= 1) return 1;
  if (n > 0x80000000) throw new RangeError(`ceilingPowerOf2 argument too large: ${n}`);
  return 2 ** (32 - Math.clz32((Math.ceil(n) - 1) >>> 0));
}

/** Largest power of two <= n (n >= 1). Returns 1 for n <= 1. */
export function floorPowerOf2(n: number): number {
  if (n <= 1) return 1;
  return 2 ** log2Floor(n);
}

/**
 * log2 of the smallest power-of-2 table size that holds `n` items under `loadFactor`
 * (matches C++ `lg_size_from_count`).
 */
export function lgSizeFromCount(n: number, loadFactor: number): number {
  const lg = log2Floor(n);
  return lg + (n > Math.floor(2 ** (lg + 1) * loadFactor) ? 2 : 1);
}

const invPow2Buf = new Float64Array(1);
const invPow2Words = new Uint32Array(invPow2Buf.buffer);

/** Exactly 2^-e for 0 <= e <= 1022 (matches Java `Util.invPow2`, C++ `inv_pow2`). */
export function invPow2(e: number): number {
  invPow2Words[0] = 0;
  invPow2Words[1] = ((1023 - e) << 20) >>> 0;
  return invPow2Buf[0]!;
}

/* ------------------------------------------------------------------------------------------ */
/* fdlibm __ieee754_log (FDLIBM 5.3, Copyright (C) 1993 by Sun Microsystems, Inc.             */
/* "Permission to use, copy, modify, and distribute this software is freely granted,          */
/*  provided that this notice is preserved.")                                                 */
/* JavaScript arithmetic is strict IEEE-754 double (no FMA contraction), so a direct port     */
/* reproduces Java's StrictMath.log bit for bit.                                              */
/* ------------------------------------------------------------------------------------------ */

const logBuf = new Float64Array(1);
const logWords = new Int32Array(logBuf.buffer);
const LN2_HI = 6.9314718036912381649e-1;
const LN2_LO = 1.90821492927058770002e-10;
const TWO54 = 1.8014398509481984e16;
const LG1 = 6.66666666666673513e-1;
const LG2 = 3.999999999940941908e-1;
const LG3 = 2.857142874366239149e-1;
const LG4 = 2.222219843214978396e-1;
const LG5 = 1.818357216161805012e-1;
const LG6 = 1.531383769920937332e-1;
const LG7 = 1.479819860511658591e-1;

/** Natural logarithm, bit-identical to Java `StrictMath.log` (fdlibm). */
export function fdlibmLog(x: number): number {
  logBuf[0] = x;
  let hx = logWords[1]!;
  const lx = logWords[0]! >>> 0;
  let k = 0;
  if (hx < 0x00100000) {
    if (((hx & 0x7fffffff) | lx) === 0) return -Infinity;
    if (hx < 0) return NaN;
    k -= 54;
    x *= TWO54;
    logBuf[0] = x;
    hx = logWords[1]!;
  }
  if (hx >= 0x7ff00000) return x + x;
  k += (hx >> 20) - 1023;
  hx &= 0x000fffff;
  let i = (hx + 0x95f64) & 0x100000;
  logBuf[0] = x;
  logWords[1] = hx | (i ^ 0x3ff00000);
  x = logBuf[0]!;
  k += i >> 20;
  const f = x - 1.0;
  let dk: number;
  let R: number;
  if ((0x000fffff & (2 + hx)) < 3) {
    if (f === 0) {
      if (k === 0) return 0;
      dk = k;
      return dk * LN2_HI + dk * LN2_LO;
    }
    R = f * f * (0.5 - 0.3333333333333333 * f);
    if (k === 0) return f - R;
    dk = k;
    return dk * LN2_HI - (R - dk * LN2_LO - f);
  }
  const s = f / (2.0 + f);
  dk = k;
  const z = s * s;
  i = hx - 0x6147a;
  const w = z * z;
  const j = 0x6b851 - hx;
  const t1 = w * (LG2 + w * (LG4 + w * LG6));
  const t2 = z * (LG1 + w * (LG3 + w * (LG5 + w * LG7)));
  i |= j;
  R = t2 + t1;
  if (i > 0) {
    const hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + R));
    return dk * LN2_HI - (hfsq - (s * (hfsq + R) + dk * LN2_LO) - f);
  }
  if (k === 0) return f - s * (f - R);
  return dk * LN2_HI - (s * (f - R) - dk * LN2_LO - f);
}
