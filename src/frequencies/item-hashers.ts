/*
 * Item hashing for FrequentItemsSketch.
 *
 * The C++ reference places items in its hash map at `fmix64(std::hash<T>()(item)) & mask`, so the
 * map layout, the order of serialized items, merge results and the tie order of frequent-item
 * lists all depend on `std::hash`. The built-in hashers reproduce `std::hash` of GNU libstdc++
 * (64-bit Linux builds, including the official Python wheels): byte-identical images then follow.
 *  - integers: `std::hash<int64_t>` is the identity (in every standard library)
 *  - strings: `std::hash<std::string>` is `std::_Hash_bytes(utf8, len, 0xc70f6907)`
 *  - doubles: `std::hash<double>` is 0 for +-0.0, else `_Hash_bytes` of the 8 bytes
 */

/**
 * Hash and equality functions for the items of a {@link FrequentItemsSketch}.
 *
 * A custom hasher only needs `hash` (any integer, e.g. a 32-bit hash code; it is taken as a
 * 64-bit two's complement value and mixed with MurmurHash3's fmix64) and `equals`, which must be
 * consistent with `hash`. Built-in hashers also implement `hash64` to reproduce 64-bit C++ hashes.
 */
export interface FrequentItemsHasher<T> {
  /** Hash of the item: an integer (safe integers are used exactly, other numbers via ToInt32). */
  hash(item: T): number;
  /** True if two items are the same item. */
  equals(a: T, b: T): boolean;
  /** Optional 64-bit hash: writes the low and high 32 bits to `out[0]` and `out[1]`. */
  hash64?(item: T, out: Uint32Array): void;
}

// _Hash_bytes multiplier 0xc6a4a7935bd1e995 and the std::hash seed 0xc70f6907
const MUL_HI = 0xc6a4a793;
const MUL_LO = 0x5bd1e995;
// the multipliers as int32 bit patterns, for mulHi
const MUL_HI_S = MUL_HI | 0;
const MUL_LO_S = MUL_LO | 0;
const HASH_SEED = 0xc70f6907;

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

function readU32(d: Uint8Array, p: number): number {
  return (d[p]! | (d[p + 1]! << 8) | (d[p + 2]! << 16) | (d[p + 3]! << 24)) >>> 0;
}

/**
 * GNU libstdc++ `std::_Hash_bytes(data, len, seed)` for 64-bit `size_t` (a MurmurHash64A
 * variant), with the 32-bit seed used by `std::hash`. Writes `[lo, hi]` into `out`.
 * @internal
 */
export function libstdcppHashBytes(data: Uint8Array, offset: number, len: number, out: Uint32Array): void {
  // hash = seed ^ (len * mul)
  const lenHi = Math.floor(len / 4294967296) >>> 0;
  let hHi = mulHi(lenHi | 0, len | 0, MUL_HI_S, MUL_LO_S);
  let hLo = (Math.imul(len >>> 0, MUL_LO) ^ HASH_SEED) >>> 0;
  let tHi: number;
  let tLo: number;
  const aligned = len & ~7;
  const end = offset + aligned;
  for (let p = offset; p < end; p += 8) {
    // data = shift_mix(load * mul) * mul
    const kLo = readU32(data, p);
    const kHi = readU32(data, p + 4);
    tHi = mulHi(kHi | 0, kLo | 0, MUL_HI_S, MUL_LO_S);
    tLo = (Math.imul(kLo, MUL_LO) ^ (tHi >>> 15)) >>> 0;
    const dHi = mulHi(tHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
    const dLo = Math.imul(tLo, MUL_LO) >>> 0;
    // hash ^= data; hash *= mul
    tHi = (hHi ^ dHi) >>> 0;
    tLo = (hLo ^ dLo) >>> 0;
    hHi = mulHi(tHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
    hLo = Math.imul(tLo, MUL_LO) >>> 0;
  }
  const rem = len & 7;
  if (rem !== 0) {
    let dLo = 0;
    let dHi = 0;
    for (let i = rem - 1; i >= 0; i--) {
      // result = (result << 8) + byte
      dHi = ((dHi << 8) | (dLo >>> 24)) >>> 0;
      dLo = ((dLo << 8) | data[end + i]!) >>> 0;
    }
    tHi = (hHi ^ dHi) >>> 0;
    tLo = (hLo ^ dLo) >>> 0;
    hHi = mulHi(tHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
    hLo = Math.imul(tLo, MUL_LO) >>> 0;
  }
  // hash = shift_mix(hash) * mul; hash = shift_mix(hash)
  tLo = (hLo ^ (hHi >>> 15)) >>> 0;
  tHi = mulHi(hHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
  out[0] = (Math.imul(tLo, MUL_LO) ^ (tHi >>> 15)) >>> 0;
  out[1] = tHi;
}

let strBuf = new Uint8Array(256);
const textEncoder = new TextEncoder();
const f64 = new Float64Array(1);
const bytesOfF64 = new Uint8Array(f64.buffer);
const scratch = new Uint32Array(2);
const TWO_POW_32 = 4294967296;
const TWO_POW_63 = 9223372036854775808;

/**
 * Writes the 64-bit two's complement of an integral number (|v| < 2^63) as `[lo, hi]`;
 * other numbers are converted with ToInt32 first.
 * @internal
 */
export function numberToWords(v: number, out: Uint32Array): void {
  if (!Number.isInteger(v) || v >= TWO_POW_63 || v < -TWO_POW_63) v = v | 0;
  if (v >= 0) {
    out[0] = v % TWO_POW_32;
    out[1] = Math.floor(v / TWO_POW_32);
  } else {
    const hi = Math.floor(v / TWO_POW_32);
    out[0] = v - hi * TWO_POW_32;
    out[1] = hi >>> 0;
  }
}

function bigintToWords(v: bigint, out: Uint32Array): void {
  const u = BigInt.asUintN(64, v);
  out[0] = Number(u & 0xffffffffn);
  out[1] = Number(u >> 32n);
}

/** SameValueZero: like `===`, except that NaN equals NaN. */
function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (a !== a && b !== b);
}

/**
 * `libstdcppHashBytes` of the UTF-8 encoding of a string whose characters are all ASCII (so its
 * UTF-8 bytes are its char codes), read directly from the string. Returns false, without writing
 * `out`, as soon as a non-ASCII character is seen.
 */
function asciiHash64(s: string, out: Uint32Array): boolean {
  const len = s.length;
  let hHi = mulHi(0, len | 0, MUL_HI_S, MUL_LO_S);
  let hLo = (Math.imul(len, MUL_LO) ^ HASH_SEED) >>> 0;
  let tHi: number;
  let tLo: number;
  const end = len & ~7;
  for (let p = 0; p < end; p += 8) {
    const c0 = s.charCodeAt(p);
    const c1 = s.charCodeAt(p + 1);
    const c2 = s.charCodeAt(p + 2);
    const c3 = s.charCodeAt(p + 3);
    const c4 = s.charCodeAt(p + 4);
    const c5 = s.charCodeAt(p + 5);
    const c6 = s.charCodeAt(p + 6);
    const c7 = s.charCodeAt(p + 7);
    if ((c0 | c1 | c2 | c3 | c4 | c5 | c6 | c7) > 0x7f) return false;
    const kLo = c0 | (c1 << 8) | (c2 << 16) | (c3 << 24);
    const kHi = c4 | (c5 << 8) | (c6 << 16) | (c7 << 24);
    // data = shift_mix(load * mul) * mul; hash ^= data; hash *= mul
    tHi = mulHi(kHi, kLo, MUL_HI_S, MUL_LO_S);
    tLo = (Math.imul(kLo, MUL_LO) ^ (tHi >>> 15)) >>> 0;
    const dHi = mulHi(tHi, tLo | 0, MUL_HI_S, MUL_LO_S);
    const dLo = Math.imul(tLo, MUL_LO) >>> 0;
    tHi = (hHi ^ dHi) >>> 0;
    tLo = (hLo ^ dLo) >>> 0;
    hHi = mulHi(tHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
    hLo = Math.imul(tLo, MUL_LO) >>> 0;
  }
  if (end < len) {
    let dLo = 0;
    let dHi = 0;
    for (let i = len - 1; i >= end; i--) {
      const c = s.charCodeAt(i);
      if (c > 0x7f) return false;
      dHi = ((dHi << 8) | (dLo >>> 24)) >>> 0;
      dLo = ((dLo << 8) | c) >>> 0;
    }
    tHi = (hHi ^ dHi) >>> 0;
    tLo = (hLo ^ dLo) >>> 0;
    hHi = mulHi(tHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
    hLo = Math.imul(tLo, MUL_LO) >>> 0;
  }
  tLo = (hLo ^ (hHi >>> 15)) >>> 0;
  tHi = mulHi(hHi | 0, tLo | 0, MUL_HI_S, MUL_LO_S);
  out[0] = (Math.imul(tLo, MUL_LO) ^ (tHi >>> 15)) >>> 0;
  out[1] = tHi;
  return true;
}

function stringHash64(item: string, out: Uint32Array): void {
  // ASCII strings (the common case) are hashed without encoding them
  if (item.length <= 1024 && asciiHash64(item, out)) return;
  const maxLen = item.length * 3;
  if (strBuf.length < maxLen) strBuf = new Uint8Array(Math.max(maxLen, strBuf.length * 2));
  const { written } = textEncoder.encodeInto(item, strBuf);
  libstdcppHashBytes(strBuf, 0, written, out);
}

function doubleHash64(item: number, out: Uint32Array): void {
  if (item === 0) {
    out[0] = 0;
    out[1] = 0;
    return;
  }
  f64[0] = item;
  libstdcppHashBytes(bytesOfF64, 0, 8, out);
}

/**
 * `std::hash<std::string>` of GNU libstdc++ over the UTF-8 bytes of the string, with string
 * equality: frequent string sketches built with it serialize exactly like C++ and Python
 * (`frequent_strings_sketch`) on Linux.
 */
export const cppStringHasher: FrequentItemsHasher<string> = {
  hash(item: string): number {
    stringHash64(item, scratch);
    return scratch[0]! | 0;
  },
  equals: (a: string, b: string): boolean => a === b,
  hash64: stringHash64,
};

/**
 * `std::hash` of 64-bit integers (the identity) for safe-integer numbers and bigints (taken as
 * 64-bit two's complement), like C++ `frequent_items_sketch<int64_t>`.
 */
export const cppInt64Hasher: FrequentItemsHasher<number | bigint> = {
  hash(item: number | bigint): number {
    if (typeof item === 'bigint') return Number(BigInt.asIntN(32, item));
    return item | 0;
  },
  equals: sameValueZero,
  hash64(item: number | bigint, out: Uint32Array): void {
    if (typeof item === 'bigint') bigintToWords(item, out);
    else numberToWords(item, out);
  },
};

/**
 * `std::hash<double>` of GNU libstdc++ (0 for +-0.0, else `_Hash_bytes` of the 8 bytes), like C++
 * `frequent_items_sketch<double>`. Equality is SameValueZero (NaN equals NaN).
 */
export const cppDoubleHasher: FrequentItemsHasher<number> = {
  hash(item: number): number {
    doubleHash64(item, scratch);
    return scratch[0]! | 0;
  },
  equals: sameValueZero,
  hash64: doubleHash64,
};

/**
 * Default hasher, choosing by the type of each item: strings use {@link cppStringHasher}, bigints
 * and integral numbers use {@link cppInt64Hasher}, other numbers {@link cppDoubleHasher}, and
 * booleans hash as 0 / 1. Equality is SameValueZero. Other types (objects) need a custom hasher.
 */
export const defaultItemHasher: FrequentItemsHasher<unknown> = {
  hash(item: unknown): number {
    defaultHash64(item, scratch);
    return scratch[0]! | 0;
  },
  equals: sameValueZero,
  hash64: defaultHash64,
};

function defaultHash64(item: unknown, out: Uint32Array): void {
  switch (typeof item) {
    case 'string':
      stringHash64(item, out);
      return;
    case 'bigint':
      bigintToWords(item, out);
      return;
    case 'number':
      if (Number.isInteger(item) && item < TWO_POW_63 && item >= -TWO_POW_63) numberToWords(item, out);
      else doubleHash64(item, out);
      return;
    case 'boolean':
      out[0] = item ? 1 : 0;
      out[1] = 0;
      return;
    default:
      throw new TypeError(
        `no default hash for items of type ${item === null ? 'null' : typeof item}: pass options.hasher`,
      );
  }
}
