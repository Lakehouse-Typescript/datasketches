/*
 * Deterministic (seeded) mutations of serialized sketches for the robustness suite.
 * Runs both under vitest and inside the plain-Node fuzz worker (no vitest imports here).
 */
import { Xoshiro128Random } from '../../src/common/random';

/** A mutated input with a short description of how it was derived. */
export interface Mutant {
  /** e.g. `trunc:17`, `set:3=0xff`, `u32:8=0xffffffff`, `flip:4`, `append:64` */
  readonly how: string;
  readonly bytes: Uint8Array;
}

/** Mutation budget for one corpus item. */
export interface MutationPlan {
  /** truncate at every length 0..maxTruncate (exclusive of the full length) */
  maxTruncate: number;
  /** header bytes (from the start) that get boundary values */
  headerBytes: number;
  /** offsets (from the start) where 16/32/64-bit length/count fields may live */
  fieldBytes: number;
  /** number of random byte-flip mutants */
  flips: number;
  /** extra random truncation points beyond maxTruncate */
  randomTruncations: number;
}

export const DEFAULT_PLAN: MutationPlan = {
  maxTruncate: 64,
  headerBytes: 32,
  fieldBytes: 40,
  flips: 40,
  randomTruncations: 8,
};

const BOUNDARY_BYTES = [0x00, 0x01, 0x7f, 0x80, 0xff];

function seedOf(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
}

function withU32(src: Uint8Array, off: number, v: number): Uint8Array {
  const b = src.slice();
  new DataView(b.buffer).setUint32(off, v >>> 0, true);
  return b;
}

function withU16(src: Uint8Array, off: number, v: number): Uint8Array {
  const b = src.slice();
  new DataView(b.buffer).setUint16(off, v, true);
  return b;
}

function withU64(src: Uint8Array, off: number, v: bigint): Uint8Array {
  const b = src.slice();
  new DataView(b.buffer).setBigUint64(off, BigInt.asUintN(64, v), true);
  return b;
}

/**
 * Generates the mutants of `bytes` (deterministic for a given `key`): truncations, boundary
 * values in header bytes, inflated 16/32/64-bit fields, random byte flips and appended garbage.
 */
export function mutate(bytes: Uint8Array, key: string, plan: MutationPlan = DEFAULT_PLAN): Mutant[] {
  const out: Mutant[] = [];
  const len = bytes.length;
  const rnd = new Xoshiro128Random(seedOf(key));
  const randInt = (n: number): number => Math.min(n - 1, Math.floor(rnd.nextDouble() * n));

  // truncation at every length up to the bound, plus random points
  for (let n = 0; n < Math.min(len, plan.maxTruncate); n++)
    out.push({ how: `trunc:${n}`, bytes: bytes.slice(0, n) });
  for (let i = 0; i < plan.randomTruncations && len > plan.maxTruncate; i++) {
    const n = plan.maxTruncate + randInt(len - plan.maxTruncate);
    out.push({ how: `trunc:${n}`, bytes: bytes.slice(0, n) });
  }

  // boundary values in every header byte
  for (let off = 0; off < Math.min(len, plan.headerBytes); off++) {
    for (const v of BOUNDARY_BYTES) {
      if (bytes[off] === v) continue;
      const b = bytes.slice();
      b[off] = v;
      out.push({ how: `set:${off}=0x${v.toString(16)}`, bytes: b });
    }
  }

  // inflated length / count fields
  const u32Values = [0xffffffff, 0x80000000, 0x10000000, len * 2 + 1, 0];
  for (let off = 0; off + 4 <= Math.min(len, plan.fieldBytes); off += 2) {
    for (const v of u32Values)
      out.push({ how: `u32:${off}=0x${(v >>> 0).toString(16)}`, bytes: withU32(bytes, off, v) });
  }
  for (let off = 0; off + 2 <= Math.min(len, plan.fieldBytes); off += 2) {
    out.push({ how: `u16:${off}=0xffff`, bytes: withU16(bytes, off, 0xffff) });
  }
  for (let off = 0; off + 8 <= Math.min(len, plan.fieldBytes); off += 4) {
    for (const v of [2n ** 53n + 1n, 2n ** 63n, 2n ** 64n - 1n]) {
      out.push({ how: `u64:${off}=0x${v.toString(16)}`, bytes: withU64(bytes, off, v) });
    }
  }

  // random byte flips (half of them in the header)
  for (let i = 0; i < plan.flips && len > 0; i++) {
    const b = bytes.slice();
    const count = 1 + randInt(4);
    const parts: string[] = [];
    for (let j = 0; j < count; j++) {
      const off = rnd.nextDouble() < 0.5 ? randInt(Math.min(len, 32)) : randInt(len);
      if (rnd.nextDouble() < 0.5) b[off] = b[off]! ^ (1 << randInt(8));
      else b[off] = randInt(256);
      parts.push(String(off));
    }
    out.push({ how: `flip:${parts.join(',')}`, bytes: b });
  }

  // appended garbage
  for (const extra of [1, 7, 64]) {
    const b = new Uint8Array(len + extra);
    b.set(bytes);
    for (let i = len; i < b.length; i++) b[i] = randInt(256);
    out.push({ how: `append:${extra}`, bytes: b });
  }
  return out;
}

/** Short random inputs not derived from a sketch. */
export function randomInputs(key: string, count: number): Mutant[] {
  const rnd = new Xoshiro128Random(seedOf(key));
  const out: Mutant[] = [{ how: 'empty', bytes: new Uint8Array(0) }];
  for (let i = 0; i < count; i++) {
    const n = 1 + Math.floor(rnd.nextDouble() * 64);
    const b = new Uint8Array(n);
    for (let j = 0; j < n; j++) b[j] = Math.floor(rnd.nextDouble() * 256);
    out.push({ how: `random:${n}`, bytes: b });
  }
  return out;
}

/** Lowercase hex of a byte array (for reports). */
export function toHex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}
