/* Test helpers shared by the sampling tests. */
import { expect } from 'vitest';
import type { RandomSource } from '../../src/common/random';
import { VarOptSketch } from '../../src/sampling';

/** Standard normal deviate (Box-Muller) from a seeded source. */
export function normal(random: RandomSource): number {
  let u = 0;
  while (u === 0) u = random.nextDouble();
  const v = random.nextDouble();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

/** A VarOpt sketch of the integers [0, n) with unit weights. */
export function createUnweightedSketch(k: number, n: number, random?: RandomSource): VarOptSketch<number> {
  const sk = new VarOptSketch<number>({ k, random });
  for (let i = 0; i < n; ++i) sk.update(i, 1.0);
  return sk;
}

/** Checks two VarOpt sketches have the same k, n and samples (items optional). */
export function checkIfEqual<T>(sk1: VarOptSketch<T>, sk2: VarOptSketch<T>, exactCompare = true): void {
  expect(sk1.getK()).toBe(sk2.getK());
  expect(sk1.getN()).toBe(sk2.getN());
  expect(sk1.getNumSamples()).toBe(sk2.getNumSamples());
  const a = Array.from(sk1);
  const b = Array.from(sk2);
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; ++i) {
    if (exactCompare) expect(a[i]!.item).toEqual(b[i]!.item);
    expect(a[i]!.weight).toBe(b[i]!.weight);
  }
}

/** Little-endian 32-bit write into a byte array. */
export function putU32(bytes: Uint8Array, offset: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(offset, v >>> 0, true);
}

/** Little-endian 16-bit write into a byte array. */
export function putU16(bytes: Uint8Array, offset: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(offset, v, true);
}

/** Little-endian double write into a byte array. */
export function putF64(bytes: Uint8Array, offset: number, v: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setFloat64(offset, v, true);
}

/** Little-endian unsigned 64-bit write into a byte array. */
export function putU64(bytes: Uint8Array, offset: number, v: bigint): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setBigUint64(offset, v, true);
}
