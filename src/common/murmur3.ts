/*
 * MurmurHash3_x64_128, ported to JavaScript using exact 32-bit arithmetic.
 *
 * MurmurHash3 was written by Austin Appleby, and is placed in the public domain.
 * This port reproduces the variant used by Apache DataSketches (C++ and Java)
 * bit for bit, so sketches built here are interchangeable with those libraries.
 *
 * 64-bit lanes are (hi, lo) pairs of 32-bit words, kept as *signed* int32 values (`| 0`)
 * in local variables so V8 holds them unboxed in machine registers; they become unsigned
 * only when stored into the Uint32Array output. The 64-bit multiply/add/rotate steps are
 * written out inline (they were generated mechanically from small templates): calling
 * helper functions would force the intermediate words through boxed heap numbers or
 * memory, which made hashing about 6x slower.
 *
 * 64-bit multiplication by a constant c uses 16-bit limbs of the low words:
 *   hi(a * c) = hi32(aLo * cLo) + aHi * cLo + aLo * cHi   (mod 2^32)
 * where hi32(aLo * cLo) is assembled from four 16x16-bit products, each < 2^32.
 */

import { DEFAULT_SEED, type Seed, seedToHiLo } from './seed';

// 64-bit constants split into hi/lo halves (as int32)
const C1_HI = 0x87c37b91 | 0;
const C1_LO = 0x114253d5 | 0;
const C2_HI = 0x4cf5ad43 | 0;
const C2_LO = 0x2745937f | 0;
const FM1_HI = 0xff51afd7 | 0;
const FM1_LO = 0xed558ccd | 0;
const FM2_HI = 0xc4ceb9fe | 0;
const FM2_LO = 0x1a85ec53 | 0;
// 16-bit limbs of the low words, for the inlined multiplications
const C1_LO_0 = C1_LO & 0xffff;
const C1_LO_1 = C1_LO >>> 16;
const C2_LO_0 = C2_LO & 0xffff;
const C2_LO_1 = C2_LO >>> 16;
const FM1_LO_0 = FM1_LO & 0xffff;
const FM1_LO_1 = FM1_LO >>> 16;
const FM2_LO_0 = FM2_LO & 0xffff;
const FM2_LO_1 = FM2_LO >>> 16;

/**
 * Output of the low-level hash: `[h1Lo, h1Hi, h2Lo, h2Hi]` as unsigned 32-bit words.
 */
export type Hash128Words = Uint32Array;

/** Allocates an output buffer for {@link murmurHash3Words}. */
export function newHashWords(): Hash128Words {
  return new Uint32Array(4);
}

/**
 * Low-level MurmurHash3_x64_128 over `data[offset, offset + length)`.
 * Writes `[h1Lo, h1Hi, h2Lo, h2Hi]` into `out`.
 */
export function murmurHash3Words(
  data: Uint8Array,
  offset: number,
  length: number,
  seedHi: number,
  seedLo: number,
  out: Hash128Words,
): void {
  // Fully inlined so that every word stays in a local (unboxed) int32 variable.
  let h1Hi = seedHi | 0;
  let h1Lo = seedLo | 0;
  let h2Hi = h1Hi;
  let h2Lo = h1Lo;
  let k1Hi: number;
  let k1Lo: number;
  let k2Hi: number;
  let k2Lo: number;

  const nblocks = length >>> 4;
  let p = offset;
  for (let i = 0; i < nblocks; i++, p += 16) {
    k1Lo = data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16) | (data[p + 3]! << 24);
    k1Hi = data[p + 4]! | (data[p + 5]! << 8) | (data[p + 6]! << 16) | (data[p + 7]! << 24);
    k2Lo = data[p + 8]! | (data[p + 9]! << 8) | (data[p + 10]! << 16) | (data[p + 11]! << 24);
    k2Hi = data[p + 12]! | (data[p + 13]! << 8) | (data[p + 14]! << 16) | (data[p + 15]! << 24);
    {
      const a0 = k1Lo & 0xffff;
      const a1 = k1Lo >>> 16;
      const p00 = Math.imul(a0, C1_LO_0);
      const mid = (Math.imul(a1, C1_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C1_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C1_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k1Hi, C1_LO) +
          Math.imul(k1Lo, C1_HI)) |
        0;
      k1Lo = Math.imul(k1Lo, C1_LO);
      k1Hi = hi;
    }
    {
      const hi = (k1Hi << 31) | (k1Lo >>> 1);
      k1Lo = (k1Lo << 31) | (k1Hi >>> 1);
      k1Hi = hi;
    }
    {
      const a0 = k1Lo & 0xffff;
      const a1 = k1Lo >>> 16;
      const p00 = Math.imul(a0, C2_LO_0);
      const mid = (Math.imul(a1, C2_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C2_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C2_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k1Hi, C2_LO) +
          Math.imul(k1Lo, C2_HI)) |
        0;
      k1Lo = Math.imul(k1Lo, C2_LO);
      k1Hi = hi;
    }
    h1Hi ^= k1Hi;
    h1Lo ^= k1Lo;
    {
      const hi = (h1Hi << 27) | (h1Lo >>> 5);
      h1Lo = (h1Lo << 27) | (h1Hi >>> 5);
      h1Hi = hi;
    }
    {
      const lo = (h1Lo + h2Lo) | 0;
      h1Hi = (h1Hi + h2Hi + (lo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0;
      h1Lo = lo;
    }
    {
      const sHi = (h1Hi << 2) | (h1Lo >>> 30);
      const sLo = h1Lo << 2;
      const lo = (sLo + h1Lo) | 0;
      h1Hi = (sHi + h1Hi + (lo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0;
      h1Lo = lo;
    }
    {
      const lo = (h1Lo + 0x52dce729) | 0;
      h1Hi = (h1Hi + (lo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0;
      h1Lo = lo;
    }
    {
      const a0 = k2Lo & 0xffff;
      const a1 = k2Lo >>> 16;
      const p00 = Math.imul(a0, C2_LO_0);
      const mid = (Math.imul(a1, C2_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C2_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C2_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k2Hi, C2_LO) +
          Math.imul(k2Lo, C2_HI)) |
        0;
      k2Lo = Math.imul(k2Lo, C2_LO);
      k2Hi = hi;
    }
    {
      const hi = (k2Lo << 1) | (k2Hi >>> 31);
      k2Lo = (k2Hi << 1) | (k2Lo >>> 31);
      k2Hi = hi;
    }
    {
      const a0 = k2Lo & 0xffff;
      const a1 = k2Lo >>> 16;
      const p00 = Math.imul(a0, C1_LO_0);
      const mid = (Math.imul(a1, C1_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C1_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C1_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k2Hi, C1_LO) +
          Math.imul(k2Lo, C1_HI)) |
        0;
      k2Lo = Math.imul(k2Lo, C1_LO);
      k2Hi = hi;
    }
    h2Hi ^= k2Hi;
    h2Lo ^= k2Lo;
    {
      const hi = (h2Hi << 31) | (h2Lo >>> 1);
      h2Lo = (h2Lo << 31) | (h2Hi >>> 1);
      h2Hi = hi;
    }
    {
      const lo = (h2Lo + h1Lo) | 0;
      h2Hi = (h2Hi + h1Hi + (lo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0;
      h2Lo = lo;
    }
    {
      const sHi = (h2Hi << 2) | (h2Lo >>> 30);
      const sLo = h2Lo << 2;
      const lo = (sLo + h2Lo) | 0;
      h2Hi = (sHi + h2Hi + (lo >>> 0 < sLo >>> 0 ? 1 : 0)) | 0;
      h2Lo = lo;
    }
    {
      const lo = (h2Lo + 0x38495ab5) | 0;
      h2Hi = (h2Hi + (lo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0;
      h2Lo = lo;
    }
  }

  // tail
  const rem = length & 15;
  const t = offset + (nblocks << 4);
  if (rem > 8) {
    k2Hi = 0;
    k2Lo = 0;
    for (let i = rem - 1; i >= 8; i--) {
      const shift = (i - 8) << 3;
      if (shift >= 32) k2Hi ^= data[t + i]! << (shift - 32);
      else k2Lo ^= data[t + i]! << shift;
    }
    {
      const a0 = k2Lo & 0xffff;
      const a1 = k2Lo >>> 16;
      const p00 = Math.imul(a0, C2_LO_0);
      const mid = (Math.imul(a1, C2_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C2_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C2_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k2Hi, C2_LO) +
          Math.imul(k2Lo, C2_HI)) |
        0;
      k2Lo = Math.imul(k2Lo, C2_LO);
      k2Hi = hi;
    }
    {
      const hi = (k2Lo << 1) | (k2Hi >>> 31);
      k2Lo = (k2Hi << 1) | (k2Lo >>> 31);
      k2Hi = hi;
    }
    {
      const a0 = k2Lo & 0xffff;
      const a1 = k2Lo >>> 16;
      const p00 = Math.imul(a0, C1_LO_0);
      const mid = (Math.imul(a1, C1_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C1_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C1_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k2Hi, C1_LO) +
          Math.imul(k2Lo, C1_HI)) |
        0;
      k2Lo = Math.imul(k2Lo, C1_LO);
      k2Hi = hi;
    }
    h2Hi ^= k2Hi;
    h2Lo ^= k2Lo;
  }
  if (rem > 0) {
    k1Hi = 0;
    k1Lo = 0;
    for (let i = Math.min(rem, 8) - 1; i >= 0; i--) {
      const shift = i << 3;
      if (shift >= 32) k1Hi ^= data[t + i]! << (shift - 32);
      else k1Lo ^= data[t + i]! << shift;
    }
    {
      const a0 = k1Lo & 0xffff;
      const a1 = k1Lo >>> 16;
      const p00 = Math.imul(a0, C1_LO_0);
      const mid = (Math.imul(a1, C1_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C1_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C1_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k1Hi, C1_LO) +
          Math.imul(k1Lo, C1_HI)) |
        0;
      k1Lo = Math.imul(k1Lo, C1_LO);
      k1Hi = hi;
    }
    {
      const hi = (k1Hi << 31) | (k1Lo >>> 1);
      k1Lo = (k1Lo << 31) | (k1Hi >>> 1);
      k1Hi = hi;
    }
    {
      const a0 = k1Lo & 0xffff;
      const a1 = k1Lo >>> 16;
      const p00 = Math.imul(a0, C2_LO_0);
      const mid = (Math.imul(a1, C2_LO_0) + (p00 >>> 16)) | 0;
      const mid2 = (Math.imul(a0, C2_LO_1) + (mid & 0xffff)) | 0;
      const hi =
        (Math.imul(a1, C2_LO_1) +
          (mid >>> 16) +
          (mid2 >>> 16) +
          Math.imul(k1Hi, C2_LO) +
          Math.imul(k1Lo, C2_HI)) |
        0;
      k1Lo = Math.imul(k1Lo, C2_LO);
      k1Hi = hi;
    }
    h1Hi ^= k1Hi;
    h1Lo ^= k1Lo;
  }

  // finalization
  const lenHi = Math.floor(length / 4294967296) | 0;
  h1Hi ^= lenHi;
  h1Lo ^= length;
  h2Hi ^= lenHi;
  h2Lo ^= length;
  {
    const lo = (h1Lo + h2Lo) | 0;
    h1Hi = (h1Hi + h2Hi + (lo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0;
    h1Lo = lo;
  }
  {
    const lo = (h2Lo + h1Lo) | 0;
    h2Hi = (h2Hi + h1Hi + (lo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0;
    h2Lo = lo;
  }
  h1Lo ^= h1Hi >>> 1;
  {
    const a0 = h1Lo & 0xffff;
    const a1 = h1Lo >>> 16;
    const p00 = Math.imul(a0, FM1_LO_0);
    const mid = (Math.imul(a1, FM1_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM1_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM1_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h1Hi, FM1_LO) +
        Math.imul(h1Lo, FM1_HI)) |
      0;
    h1Lo = Math.imul(h1Lo, FM1_LO);
    h1Hi = hi;
  }
  h1Lo ^= h1Hi >>> 1;
  {
    const a0 = h1Lo & 0xffff;
    const a1 = h1Lo >>> 16;
    const p00 = Math.imul(a0, FM2_LO_0);
    const mid = (Math.imul(a1, FM2_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM2_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM2_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h1Hi, FM2_LO) +
        Math.imul(h1Lo, FM2_HI)) |
      0;
    h1Lo = Math.imul(h1Lo, FM2_LO);
    h1Hi = hi;
  }
  h1Lo ^= h1Hi >>> 1;
  h2Lo ^= h2Hi >>> 1;
  {
    const a0 = h2Lo & 0xffff;
    const a1 = h2Lo >>> 16;
    const p00 = Math.imul(a0, FM1_LO_0);
    const mid = (Math.imul(a1, FM1_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM1_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM1_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h2Hi, FM1_LO) +
        Math.imul(h2Lo, FM1_HI)) |
      0;
    h2Lo = Math.imul(h2Lo, FM1_LO);
    h2Hi = hi;
  }
  h2Lo ^= h2Hi >>> 1;
  {
    const a0 = h2Lo & 0xffff;
    const a1 = h2Lo >>> 16;
    const p00 = Math.imul(a0, FM2_LO_0);
    const mid = (Math.imul(a1, FM2_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM2_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM2_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h2Hi, FM2_LO) +
        Math.imul(h2Lo, FM2_HI)) |
      0;
    h2Lo = Math.imul(h2Lo, FM2_LO);
    h2Hi = hi;
  }
  h2Lo ^= h2Hi >>> 1;
  {
    const lo = (h1Lo + h2Lo) | 0;
    h1Hi = (h1Hi + h2Hi + (lo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0;
    h1Lo = lo;
  }
  {
    const lo = (h2Lo + h1Lo) | 0;
    h2Hi = (h2Hi + h1Hi + (lo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0;
    h2Lo = lo;
  }
  out[0] = h1Lo;
  out[1] = h1Hi;
  out[2] = h2Lo;
  out[3] = h2Hi;
}

/**
 * Specialized MurmurHash3_x64_128 of a single 64-bit little-endian word
 * (equivalent to hashing the 8 bytes of an int64 / double).
 */
export function murmurHash3Word64(
  keyHi: number,
  keyLo: number,
  seedHi: number,
  seedLo: number,
  out: Hash128Words,
): void {
  // Fully inlined so that every word stays in a local (unboxed) int32 variable.
  let kHi = keyHi | 0;
  let kLo = keyLo | 0;
  {
    const a0 = kLo & 0xffff;
    const a1 = kLo >>> 16;
    const p00 = Math.imul(a0, C1_LO_0);
    const mid = (Math.imul(a1, C1_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, C1_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, C1_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(kHi, C1_LO) +
        Math.imul(kLo, C1_HI)) |
      0;
    kLo = Math.imul(kLo, C1_LO);
    kHi = hi;
  }
  {
    const hi = (kHi << 31) | (kLo >>> 1);
    kLo = (kLo << 31) | (kHi >>> 1);
    kHi = hi;
  }
  {
    const a0 = kLo & 0xffff;
    const a1 = kLo >>> 16;
    const p00 = Math.imul(a0, C2_LO_0);
    const mid = (Math.imul(a1, C2_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, C2_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, C2_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(kHi, C2_LO) +
        Math.imul(kLo, C2_HI)) |
      0;
    kLo = Math.imul(kLo, C2_LO);
    kHi = hi;
  }
  let h1Hi = (seedHi ^ kHi) | 0;
  let h1Lo = (seedLo ^ kLo) | 0;
  let h2Hi = seedHi | 0;
  let h2Lo = seedLo ^ 8;
  h1Lo ^= 8;
  {
    const lo = (h1Lo + h2Lo) | 0;
    h1Hi = (h1Hi + h2Hi + (lo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0;
    h1Lo = lo;
  }
  {
    const lo = (h2Lo + h1Lo) | 0;
    h2Hi = (h2Hi + h1Hi + (lo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0;
    h2Lo = lo;
  }
  h1Lo ^= h1Hi >>> 1;
  {
    const a0 = h1Lo & 0xffff;
    const a1 = h1Lo >>> 16;
    const p00 = Math.imul(a0, FM1_LO_0);
    const mid = (Math.imul(a1, FM1_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM1_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM1_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h1Hi, FM1_LO) +
        Math.imul(h1Lo, FM1_HI)) |
      0;
    h1Lo = Math.imul(h1Lo, FM1_LO);
    h1Hi = hi;
  }
  h1Lo ^= h1Hi >>> 1;
  {
    const a0 = h1Lo & 0xffff;
    const a1 = h1Lo >>> 16;
    const p00 = Math.imul(a0, FM2_LO_0);
    const mid = (Math.imul(a1, FM2_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM2_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM2_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h1Hi, FM2_LO) +
        Math.imul(h1Lo, FM2_HI)) |
      0;
    h1Lo = Math.imul(h1Lo, FM2_LO);
    h1Hi = hi;
  }
  h1Lo ^= h1Hi >>> 1;
  h2Lo ^= h2Hi >>> 1;
  {
    const a0 = h2Lo & 0xffff;
    const a1 = h2Lo >>> 16;
    const p00 = Math.imul(a0, FM1_LO_0);
    const mid = (Math.imul(a1, FM1_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM1_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM1_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h2Hi, FM1_LO) +
        Math.imul(h2Lo, FM1_HI)) |
      0;
    h2Lo = Math.imul(h2Lo, FM1_LO);
    h2Hi = hi;
  }
  h2Lo ^= h2Hi >>> 1;
  {
    const a0 = h2Lo & 0xffff;
    const a1 = h2Lo >>> 16;
    const p00 = Math.imul(a0, FM2_LO_0);
    const mid = (Math.imul(a1, FM2_LO_0) + (p00 >>> 16)) | 0;
    const mid2 = (Math.imul(a0, FM2_LO_1) + (mid & 0xffff)) | 0;
    const hi =
      (Math.imul(a1, FM2_LO_1) +
        (mid >>> 16) +
        (mid2 >>> 16) +
        Math.imul(h2Hi, FM2_LO) +
        Math.imul(h2Lo, FM2_HI)) |
      0;
    h2Lo = Math.imul(h2Lo, FM2_LO);
    h2Hi = hi;
  }
  h2Lo ^= h2Hi >>> 1;
  {
    const lo = (h1Lo + h2Lo) | 0;
    h1Hi = (h1Hi + h2Hi + (lo >>> 0 < h1Lo >>> 0 ? 1 : 0)) | 0;
    h1Lo = lo;
  }
  {
    const lo = (h2Lo + h1Lo) | 0;
    h2Hi = (h2Hi + h1Hi + (lo >>> 0 < h2Lo >>> 0 ? 1 : 0)) | 0;
    h2Lo = lo;
  }
  out[0] = h1Lo;
  out[1] = h1Hi;
  out[2] = h2Lo;
  out[3] = h2Hi;
}

/**
 * Specialized MurmurHash3_x64_128 of two 64-bit little-endian words (16 bytes, one full block).
 */
export function murmurHash3Words128(
  aHi: number,
  aLo: number,
  bHi: number,
  bLo: number,
  seedHi: number,
  seedLo: number,
  out: Hash128Words,
): void {
  const buf = scratch16;
  writeU32LE(buf, 0, aLo);
  writeU32LE(buf, 4, aHi);
  writeU32LE(buf, 8, bLo);
  writeU32LE(buf, 12, bHi);
  murmurHash3Words(buf, 0, 16, seedHi, seedLo, out);
}

const scratch16 = new Uint8Array(16);

function writeU32LE(buf: Uint8Array, off: number, v: number): void {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >>> 8) & 0xff;
  buf[off + 2] = (v >>> 16) & 0xff;
  buf[off + 3] = (v >>> 24) & 0xff;
}

/** Convenience result type of {@link murmurHash3}. */
export interface Hash128 {
  h1: bigint;
  h2: bigint;
}

/**
 * MurmurHash3_x64_128 of a byte array, returning both 64-bit halves as unsigned bigints.
 * This is a convenience API; sketches use the allocation-free low-level functions.
 */
export function murmurHash3(data: Uint8Array, seed: Seed = DEFAULT_SEED): Hash128 {
  const [seedHi, seedLo] = seedToHiLo(seed);
  const out = newHashWords();
  murmurHash3Words(data, 0, data.length, seedHi, seedLo, out);
  return {
    h1: (BigInt(out[1]!) << 32n) | BigInt(out[0]!),
    h2: (BigInt(out[3]!) << 32n) | BigInt(out[2]!),
  };
}

/**
 * Computes the 16-bit seed hash stored in serialized sketches to detect seed mismatches.
 * Matches `compute_seed_hash` (C++) and `Util.computeSeedHash` (Java).
 * @throws Error if the seed hash is zero (such seeds are not allowed)
 */
export function computeSeedHash(seed: Seed = DEFAULT_SEED): number {
  const [seedHi, seedLo] = seedToHiLo(seed);
  const out = newHashWords();
  murmurHash3Word64(seedHi, seedLo, 0, 0, out);
  const h = out[0]! & 0xffff;
  if (h === 0) {
    throw new Error(`The given seed ${String(seed)} produced a seedHash of zero. Choose a different seed.`);
  }
  return h;
}
