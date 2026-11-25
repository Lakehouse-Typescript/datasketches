/*
 * XXHash64 (xxHash, 64-bit variant by Yann Collet), ported to JavaScript using exact 32-bit
 * arithmetic. Port of datasketches-cpp `common/include/xxhash64.h` (Stephan Brumme's
 * implementation, zlib license) and Java `org.apache.datasketches.hash.XxHash64`.
 *
 * Used by the Bloom filter (both hashes) and by version 2 of the Count-Min sketch.
 *
 * 64-bit lanes are (hi, lo) pairs of unsigned 32-bit integers held in local variables (the high
 * word of a product comes from mulHi, the low word from Math.imul), so hashing allocates nothing.
 */

import { normalizeSeed, type Seed } from '../common/seed';

// PRIME64_1 .. PRIME64_5, split into 32-bit halves
const P1_HI = 0x9e3779b1;
const P1_LO = 0x85ebca87;
const P2_HI = 0xc2b2ae3d;
const P2_LO = 0x27d4eb4f;
const P3_HI = 0x165667b1;
const P3_LO = 0x9e3779f9;
const P4_HI = 0x85ebca77;
const P4_LO = 0xc2b2ae63;
const P5_HI = 0x27d4eb2f;
const P5_LO = 0x165667c5;
// the multipliers as int32 bit patterns, for mulHi
const P1_HI_S = P1_HI | 0;
const P1_LO_S = P1_LO | 0;
const P2_HI_S = P2_HI | 0;
const P2_LO_S = P2_LO | 0;
const P3_HI_S = P3_HI | 0;
const P3_LO_S = P3_LO | 0;
const P5_HI_S = P5_HI | 0;
const P5_LO_S = P5_LO | 0;

function readU32(data: Uint8Array, p: number): number {
  return (data[p]! | (data[p + 1]! << 8) | (data[p + 2]! << 16) | (data[p + 3]! << 24)) >>> 0;
}

/**
 * High 32 bits of (aHi,aLo) * (bHi,bLo) mod 2^64 (the low 32 bits are Math.imul(aLo, bLo)), as a
 * signed int32. Arguments are int32 bit patterns: callers pass `x | 0`, so that a call the JIT does
 * not inline passes and returns Smis instead of boxing values >= 2^31.
 */
function mulHi(aHi: number, aLo: number, bHi: number, bLo: number): number {
  const a0 = aLo & 0xffff;
  const a1 = aLo >>> 16;
  const b0 = bLo & 0xffff;
  const b1 = bLo >>> 16;
  const mid = a1 * b0 + ((a0 * b0) >>> 16);
  const mid2 = a0 * b1 + (mid & 0xffff);
  return (a1 * b1 + (mid >>> 16) + (mid2 >>> 16) + Math.imul(aHi, bLo) + Math.imul(aLo, bHi)) | 0;
}

/**
 * Low-level XXHash64 of a single 64-bit little-endian word (the 8 bytes of an int64, uint64 or
 * double), equivalent to {@link xxHash64Words} over those 8 bytes. Writes `[lo, hi]` into `out`.
 * Written with local variables only: this is the hot path of integer updates.
 * @internal
 */
export function xxHash64Word64(
  keyHi: number,
  keyLo: number,
  seedHi: number,
  seedLo: number,
  out: Uint32Array | Int32Array,
): void {
  // h = seed + P5 + 8
  let s = (seedLo >>> 0) + P5_LO + 8;
  let hLo = s >>> 0;
  let hHi = ((seedHi >>> 0) + P5_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
  // k = rotl(key * P2, 31) * P1
  let tLo = Math.imul(keyLo, P2_LO) >>> 0;
  let tHi = mulHi(keyHi | 0, keyLo | 0, P2_HI_S, P2_LO_S);
  let uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
  let uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
  tLo = Math.imul(uLo, P1_LO) >>> 0;
  tHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
  // h = rotl(h ^ k, 27) * P1 + P4
  hHi = (hHi ^ tHi) >>> 0;
  hLo = (hLo ^ tLo) >>> 0;
  uHi = ((hHi << 27) | (hLo >>> 5)) >>> 0;
  uLo = ((hLo << 27) | (hHi >>> 5)) >>> 0;
  tLo = Math.imul(uLo, P1_LO) >>> 0;
  tHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
  s = tLo + P4_LO;
  hLo = s >>> 0;
  hHi = (tHi + P4_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
  // avalanche: h ^= h >> 33; h *= P2; h ^= h >> 29; h *= P3; h ^= h >> 32
  hLo = (hLo ^ (hHi >>> 1)) >>> 0;
  tLo = Math.imul(hLo, P2_LO) >>> 0;
  tHi = mulHi(hHi | 0, hLo | 0, P2_HI_S, P2_LO_S);
  hLo = (tLo ^ ((tLo >>> 29) | (tHi << 3))) >>> 0;
  hHi = (tHi ^ (tHi >>> 29)) >>> 0;
  tLo = Math.imul(hLo, P3_LO) >>> 0;
  tHi = mulHi(hHi | 0, hLo | 0, P3_HI_S, P3_LO_S);
  out[0] = (tLo ^ tHi) >>> 0;
  out[1] = tHi;
}

/**
 * First, seed-independent half of {@link xxHash64Word64}: the key round
 * `k = rotl(key * P2, 31) * P1` of a 64-bit word, written to `out` as `[lo, hi]`. Sketches that
 * hash the same word with several seeds (Bloom filter, Count-Min rows) compute it once and call
 * {@link xxHash64Word64Finish} per seed.
 * @internal
 */
export function xxHash64Word64Key(keyHi: number, keyLo: number, out: Uint32Array | Int32Array): void {
  const tLo = Math.imul(keyLo, P2_LO) >>> 0;
  const tHi = mulHi(keyHi | 0, keyLo | 0, P2_HI_S, P2_LO_S);
  const uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
  const uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
  out[0] = Math.imul(uLo, P1_LO);
  out[1] = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
}

/**
 * Second half of {@link xxHash64Word64}: XXHash64 of a 64-bit word from its key round `k` (see
 * {@link xxHash64Word64Key}) and the seed. Writes `[lo, hi]` into `out`.
 * @internal
 */
export function xxHash64Word64Finish(
  kHi: number,
  kLo: number,
  seedHi: number,
  seedLo: number,
  out: Uint32Array | Int32Array,
): void {
  // h = seed + P5 + 8; h = rotl(h ^ k, 27) * P1 + P4
  let s = (seedLo >>> 0) + P5_LO + 8;
  let hLo = ((s >>> 0) ^ kLo) >>> 0;
  let hHi = ((((seedHi >>> 0) + P5_HI + (s > 0xffffffff ? 1 : 0)) >>> 0) ^ kHi) >>> 0;
  const uHi = ((hHi << 27) | (hLo >>> 5)) >>> 0;
  const uLo = ((hLo << 27) | (hHi >>> 5)) >>> 0;
  let tLo = Math.imul(uLo, P1_LO) >>> 0;
  let tHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
  s = tLo + P4_LO;
  hLo = s >>> 0;
  hHi = (tHi + P4_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
  // avalanche: h ^= h >> 33; h *= P2; h ^= h >> 29; h *= P3; h ^= h >> 32
  hLo = (hLo ^ (hHi >>> 1)) >>> 0;
  tLo = Math.imul(hLo, P2_LO) >>> 0;
  tHi = mulHi(hHi | 0, hLo | 0, P2_HI_S, P2_LO_S);
  hLo = (tLo ^ ((tLo >>> 29) | (tHi << 3))) >>> 0;
  hHi = (tHi ^ (tHi >>> 29)) >>> 0;
  tLo = Math.imul(hLo, P3_LO) >>> 0;
  tHi = mulHi(hHi | 0, hLo | 0, P3_HI_S, P3_LO_S);
  out[0] = (tLo ^ tHi) >>> 0;
  out[1] = tHi;
}

/**
 * Low-level XXHash64 of `data[offset, offset + length)` with a 64-bit seed given as unsigned
 * 32-bit halves. Writes the hash into `out` as `[lo, hi]` (unsigned 32-bit words).
 * @internal
 */
export function xxHash64Words(
  data: Uint8Array,
  offset: number,
  length: number,
  seedHi: number,
  seedLo: number,
  out: Uint32Array | Int32Array,
): void {
  seedHi >>>= 0;
  seedLo >>>= 0;
  let p = offset;
  const end = offset + length;
  let hHi: number;
  let hLo: number;
  let s: number;
  let tHi: number;
  let tLo: number;
  let uHi: number;
  let uLo: number;
  let kHi: number;
  let kLo: number;
  if (length >= 32) {
    // v1 = seed + P1 + P2; v2 = seed + P2; v3 = seed; v4 = seed - P1
    s = seedLo + P1_LO;
    let v1Lo = s >>> 0;
    let v1Hi = (seedHi + P1_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
    s = v1Lo + P2_LO;
    v1Lo = s >>> 0;
    v1Hi = (v1Hi + P2_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
    s = seedLo + P2_LO;
    let v2Lo = s >>> 0;
    let v2Hi = (seedHi + P2_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
    let v3Lo = seedLo;
    let v3Hi = seedHi;
    // seed - P1 = seed + ~P1 + 1
    s = seedLo + (~P1_LO >>> 0) + 1;
    let v4Lo = s >>> 0;
    let v4Hi = (seedHi + (~P1_HI >>> 0) + Math.floor(s / 4294967296)) >>> 0;
    const stopBlock = end - 32;
    while (p <= stopBlock) {
      // v = rotl(v + input * P2, 31) * P1, for each lane
      kLo = readU32(data, p);
      kHi = readU32(data, p + 4);
      s = v1Lo + (Math.imul(kLo, P2_LO) >>> 0);
      tHi = (v1Hi + mulHi(kHi | 0, kLo | 0, P2_HI_S, P2_LO_S) + (s > 0xffffffff ? 1 : 0)) >>> 0;
      tLo = s >>> 0;
      uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
      uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
      v1Lo = Math.imul(uLo, P1_LO) >>> 0;
      v1Hi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);

      kLo = readU32(data, p + 8);
      kHi = readU32(data, p + 12);
      s = v2Lo + (Math.imul(kLo, P2_LO) >>> 0);
      tHi = (v2Hi + mulHi(kHi | 0, kLo | 0, P2_HI_S, P2_LO_S) + (s > 0xffffffff ? 1 : 0)) >>> 0;
      tLo = s >>> 0;
      uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
      uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
      v2Lo = Math.imul(uLo, P1_LO) >>> 0;
      v2Hi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);

      kLo = readU32(data, p + 16);
      kHi = readU32(data, p + 20);
      s = v3Lo + (Math.imul(kLo, P2_LO) >>> 0);
      tHi = (v3Hi + mulHi(kHi | 0, kLo | 0, P2_HI_S, P2_LO_S) + (s > 0xffffffff ? 1 : 0)) >>> 0;
      tLo = s >>> 0;
      uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
      uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
      v3Lo = Math.imul(uLo, P1_LO) >>> 0;
      v3Hi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);

      kLo = readU32(data, p + 24);
      kHi = readU32(data, p + 28);
      s = v4Lo + (Math.imul(kLo, P2_LO) >>> 0);
      tHi = (v4Hi + mulHi(kHi | 0, kLo | 0, P2_HI_S, P2_LO_S) + (s > 0xffffffff ? 1 : 0)) >>> 0;
      tLo = s >>> 0;
      uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
      uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
      v4Lo = Math.imul(uLo, P1_LO) >>> 0;
      v4Hi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
      p += 32;
    }
    // h = rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)
    hHi = ((v1Hi << 1) | (v1Lo >>> 31)) >>> 0;
    hLo = ((v1Lo << 1) | (v1Hi >>> 31)) >>> 0;
    s = hLo + (((v2Lo << 7) | (v2Hi >>> 25)) >>> 0);
    hHi = (hHi + (((v2Hi << 7) | (v2Lo >>> 25)) >>> 0) + (s > 0xffffffff ? 1 : 0)) >>> 0;
    hLo = s >>> 0;
    s = hLo + (((v3Lo << 12) | (v3Hi >>> 20)) >>> 0);
    hHi = (hHi + (((v3Hi << 12) | (v3Lo >>> 20)) >>> 0) + (s > 0xffffffff ? 1 : 0)) >>> 0;
    hLo = s >>> 0;
    s = hLo + (((v4Lo << 18) | (v4Hi >>> 14)) >>> 0);
    hHi = (hHi + (((v4Hi << 18) | (v4Lo >>> 14)) >>> 0) + (s > 0xffffffff ? 1 : 0)) >>> 0;
    hLo = s >>> 0;
    // h = (h ^ round(0, v)) * P1 + P4, for each lane
    for (let lane = 0; lane < 4; lane++) {
      kHi = lane === 0 ? v1Hi : lane === 1 ? v2Hi : lane === 2 ? v3Hi : v4Hi;
      kLo = lane === 0 ? v1Lo : lane === 1 ? v2Lo : lane === 2 ? v3Lo : v4Lo;
      tLo = Math.imul(kLo, P2_LO) >>> 0;
      tHi = mulHi(kHi | 0, kLo | 0, P2_HI_S, P2_LO_S);
      uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
      uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
      tLo = Math.imul(uLo, P1_LO) >>> 0;
      tHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
      hHi = (hHi ^ tHi) >>> 0;
      hLo = (hLo ^ tLo) >>> 0;
      tLo = Math.imul(hLo, P1_LO) >>> 0;
      tHi = mulHi(hHi | 0, hLo | 0, P1_HI_S, P1_LO_S);
      s = tLo + P4_LO;
      hLo = s >>> 0;
      hHi = (tHi + P4_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
    }
  } else {
    s = seedLo + P5_LO;
    hLo = s >>> 0;
    hHi = (seedHi + P5_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
  }
  // h += totalLength
  s = hLo + (length >>> 0);
  hHi = (hHi + Math.floor(length / 4294967296) + (s > 0xffffffff ? 1 : 0)) >>> 0;
  hLo = s >>> 0;

  for (; p + 8 <= end; p += 8) {
    // h = rotl(h ^ round(0, k), 27) * P1 + P4
    kLo = readU32(data, p);
    kHi = readU32(data, p + 4);
    tLo = Math.imul(kLo, P2_LO) >>> 0;
    tHi = mulHi(kHi | 0, kLo | 0, P2_HI_S, P2_LO_S);
    uHi = ((tHi << 31) | (tLo >>> 1)) >>> 0;
    uLo = ((tLo << 31) | (tHi >>> 1)) >>> 0;
    tLo = Math.imul(uLo, P1_LO) >>> 0;
    tHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
    hHi = (hHi ^ tHi) >>> 0;
    hLo = (hLo ^ tLo) >>> 0;
    uHi = ((hHi << 27) | (hLo >>> 5)) >>> 0;
    uLo = ((hLo << 27) | (hHi >>> 5)) >>> 0;
    tLo = Math.imul(uLo, P1_LO) >>> 0;
    tHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
    s = tLo + P4_LO;
    hLo = s >>> 0;
    hHi = (tHi + P4_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
  }
  if (p + 4 <= end) {
    // h = rotl(h ^ (u32 * P1), 23) * P2 + P3
    kLo = readU32(data, p);
    tLo = Math.imul(kLo, P1_LO) >>> 0;
    tHi = mulHi(0, kLo | 0, P1_HI_S, P1_LO_S);
    hHi = (hHi ^ tHi) >>> 0;
    hLo = (hLo ^ tLo) >>> 0;
    uHi = ((hHi << 23) | (hLo >>> 9)) >>> 0;
    uLo = ((hLo << 23) | (hHi >>> 9)) >>> 0;
    tLo = Math.imul(uLo, P2_LO) >>> 0;
    tHi = mulHi(uHi | 0, uLo | 0, P2_HI_S, P2_LO_S);
    s = tLo + P3_LO;
    hLo = s >>> 0;
    hHi = (tHi + P3_HI + (s > 0xffffffff ? 1 : 0)) >>> 0;
    p += 4;
  }
  while (p < end) {
    // h = rotl(h ^ (byte * P5), 11) * P1
    kLo = data[p++]!;
    tLo = Math.imul(kLo, P5_LO) >>> 0;
    tHi = mulHi(0, kLo | 0, P5_HI_S, P5_LO_S);
    hHi = (hHi ^ tHi) >>> 0;
    hLo = (hLo ^ tLo) >>> 0;
    uHi = ((hHi << 11) | (hLo >>> 21)) >>> 0;
    uLo = ((hLo << 11) | (hHi >>> 21)) >>> 0;
    hLo = Math.imul(uLo, P1_LO) >>> 0;
    hHi = mulHi(uHi | 0, uLo | 0, P1_HI_S, P1_LO_S);
  }
  // avalanche: h ^= h >> 33; h *= P2; h ^= h >> 29; h *= P3; h ^= h >> 32
  hLo = (hLo ^ (hHi >>> 1)) >>> 0;
  tLo = Math.imul(hLo, P2_LO) >>> 0;
  tHi = mulHi(hHi | 0, hLo | 0, P2_HI_S, P2_LO_S);
  hLo = (tLo ^ ((tLo >>> 29) | (tHi << 3))) >>> 0;
  hHi = (tHi ^ (tHi >>> 29)) >>> 0;
  tLo = Math.imul(hLo, P3_LO) >>> 0;
  tHi = mulHi(hHi | 0, hLo | 0, P3_HI_S, P3_LO_S);
  out[0] = (tLo ^ tHi) >>> 0;
  out[1] = tHi;
}

/**
 * XXHash64 of a byte array, as an unsigned 64-bit bigint. Bit-compatible with the C++
 * `XXHash64::hash(data, size, seed)` and Java `XxHash64.hashBytes`.
 * This is a convenience API; sketches use the allocation-free low-level functions.
 * @param data bytes to hash
 * @param seed 64-bit seed (default 0); bigints are taken modulo 2^64
 */
export function xxHash64(data: Uint8Array, seed: Seed = 0n): bigint {
  const s = normalizeSeed(seed);
  const out = new Uint32Array(2);
  xxHash64Words(data, 0, data.length, Number(s >> 32n), Number(s & 0xffffffffn), out);
  return (BigInt(out[1]!) << 32n) | BigInt(out[0]!);
}
