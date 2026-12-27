/*
 * Hashing of user-supplied values, compatible with the `update(...)` overloads of the
 * Java and C++ DataSketches libraries:
 *
 *  - integers (safe-integer `number`s and `bigint`s) are hashed as 8-byte little-endian int64,
 *    like `update(long)` in Java and `update(int64_t)` in C++ (Python `update(int)`).
 *  - non-integer `number`s (and NaN / +-Infinity) are hashed as canonicalized IEEE-754 doubles,
 *    like `update(double)` (-0.0 becomes 0.0 and every NaN becomes Java's canonical NaN).
 *  - strings are hashed as their UTF-8 bytes, like `update(String)` / `update(std::string)`.
 *    The empty string is ignored.
 *  - `Uint8Array` (or any `ArrayBufferView`) is hashed as raw bytes. Empty arrays are ignored.
 *
 * Note: in JavaScript `2.0 === 2`, so an integral double is hashed like an integer. Use the
 * explicit `hashDouble` path (exposed by sketches as `updateDouble`) to force double semantics.
 */

import { murmurHash3Word64, murmurHash3Words, type Hash128Words } from './murmur3';

/** A value that can be presented to a hashing sketch. */
export type SketchInput = number | bigint | string | Uint8Array | ArrayBufferView;

const f64 = new Float64Array(1);
const u32OfF64 = new Uint32Array(f64.buffer);
const TWO_POW_63 = 9223372036854775808;

const encoder = new TextEncoder();
let strBuf = new Uint8Array(256);

/** Hashes an int64 given as a JS number (must be an integer with |v| < 2^63). */
export function hashInt64Number(value: number, seedHi: number, seedLo: number, out: Hash128Words): void {
  let hi: number;
  let lo: number;
  if (value >= 0) {
    lo = value % 4294967296;
    hi = Math.floor(value / 4294967296);
  } else {
    // two's complement of |value|
    const a = -value;
    let aLo = a % 4294967296;
    let aHi = Math.floor(a / 4294967296);
    aLo = ~aLo >>> 0;
    aHi = ~aHi >>> 0;
    // +1
    aLo = aLo + 1;
    if (aLo > 0xffffffff) {
      aLo = 0;
      aHi = (aHi + 1) >>> 0;
    }
    lo = aLo;
    hi = aHi;
  }
  murmurHash3Word64(hi >>> 0, lo >>> 0, seedHi, seedLo, out);
}

/** Hashes an integer bigint as a 64-bit two's complement value (accepts the int64 and uint64 ranges). */
export function hashBigInt(value: bigint, seedHi: number, seedLo: number, out: Hash128Words): void {
  if (value < -0x8000000000000000n || value > 0xffffffffffffffffn) {
    throw new RangeError(`bigint value out of 64-bit range: ${value}`);
  }
  const u = BigInt.asUintN(64, value);
  murmurHash3Word64(Number(u >> 32n), Number(u & 0xffffffffn), seedHi, seedLo, out);
}

/** Hashes a double after Java-compatible canonicalization (-0.0 -> 0.0, NaN -> 0x7ff8000000000000). */
export function hashDouble(value: number, seedHi: number, seedLo: number, out: Hash128Words): void {
  if (value === 0) {
    murmurHash3Word64(0, 0, seedHi, seedLo, out);
  } else if (Number.isNaN(value)) {
    murmurHash3Word64(0x7ff80000, 0, seedHi, seedLo, out);
  } else {
    f64[0] = value;
    murmurHash3Word64(u32OfF64[1]!, u32OfF64[0]!, seedHi, seedLo, out);
  }
}

/** Hashes the UTF-8 encoding of a string. Returns false (and does nothing) for the empty string. */
export function hashString(value: string, seedHi: number, seedLo: number, out: Hash128Words): boolean {
  if (value.length === 0) return false;
  const maxLen = value.length * 3;
  if (strBuf.length < maxLen) strBuf = new Uint8Array(Math.max(maxLen, strBuf.length * 2));
  const { written } = encoder.encodeInto(value, strBuf);
  murmurHash3Words(strBuf, 0, written, seedHi, seedLo, out);
  return true;
}

/** Hashes raw bytes. Returns false (and does nothing) for an empty array. */
export function hashBytes(
  value: ArrayBufferView,
  seedHi: number,
  seedLo: number,
  out: Hash128Words,
): boolean {
  if (value.byteLength === 0) return false;
  const bytes =
    value instanceof Uint8Array ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  murmurHash3Words(bytes, 0, bytes.length, seedHi, seedLo, out);
  return true;
}

/** Encodes a string as UTF-8. */
export function utf8Encode(value: string): Uint8Array {
  return encoder.encode(value);
}

const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/** Decodes UTF-8 bytes into a string. */
export function utf8Decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/**
 * Hashes any supported input value (see module docs for the type mapping).
 * Returns false if the value is empty (empty string / empty byte array) and must be ignored.
 * @throws TypeError for unsupported value types
 */
export function hashValue(value: SketchInput, seedHi: number, seedLo: number, out: Hash128Words): boolean {
  switch (typeof value) {
    case 'number':
      if (Number.isInteger(value) && value < TWO_POW_63 && value >= -TWO_POW_63) {
        hashInt64Number(value, seedHi, seedLo, out);
      } else {
        hashDouble(value, seedHi, seedLo, out);
      }
      return true;
    case 'bigint':
      hashBigInt(value, seedHi, seedLo, out);
      return true;
    case 'string':
      return hashString(value, seedHi, seedLo, out);
    default:
      if (ArrayBuffer.isView(value)) return hashBytes(value, seedHi, seedLo, out);
      throw new TypeError(`unsupported value type: ${value === null ? 'null' : typeof value}`);
  }
}
