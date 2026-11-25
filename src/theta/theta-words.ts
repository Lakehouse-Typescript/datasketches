/*
 * 64-bit keys as pairs of unsigned 32-bit words: views and helpers shared by the Theta and
 * Tuple internals.
 */

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Index of the low 32-bit word of a 64-bit key within its pair of words. @internal */
export const LO = LITTLE_ENDIAN ? 0 : 1;
/** Index of the high 32-bit word of a 64-bit key within its pair of words. @internal */
export const HI = 1 - LO;

/** Returns a Uint32Array view (two words per key) over the memory of a BigUint64Array. @internal */
export function wordsOf(keys: BigUint64Array): Uint32Array {
  return new Uint32Array(keys.buffer, keys.byteOffset, keys.length * 2);
}

/** Combines two unsigned 32-bit halves into a bigint. @internal */
export function toBigInt(hi: number, lo: number): bigint {
  return (BigInt(hi) << 32n) | BigInt(lo);
}

/** Splits a 64-bit bigint into [hi, lo] unsigned 32-bit halves. @internal */
export function hiOf(v: bigint): number {
  return Number((v >> 32n) & 0xffffffffn);
}

/** @internal */
export function loOf(v: bigint): number {
  return Number(v & 0xffffffffn);
}

/** True if (aHi, aLo) < (bHi, bLo) as unsigned 64-bit values. @internal */
export function lessThan(aHi: number, aLo: number, bHi: number, bLo: number): boolean {
  return aHi < bHi || (aHi === bHi && aLo < bLo);
}
