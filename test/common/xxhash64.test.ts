import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  xxHash64,
  xxHash64Word64,
  xxHash64Word64Finish,
  xxHash64Word64Key,
  xxHash64Words,
} from '../../src/common/xxhash64';

interface Vector {
  len: number;
  seed: string;
  hash: string;
}

const fixtures = JSON.parse(
  readFileSync(join(import.meta.dirname, '../fixtures/common/xxhash64.json'), 'utf8'),
) as { vectors: Vector[] };

// the input of the vectors: b[i] = (uint8_t)(i * 131 + 7), see compat/cpp/filters_xxhash64_vectors.cpp
const input = new Uint8Array(300);
for (let i = 0; i < 300; i++) input[i] = (i * 131 + 7) & 0xff;
const enc = new TextEncoder();
const le64 = (v: bigint): Uint8Array => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt.asUintN(64, v), true);
  return b;
};

describe('XXHash64', () => {
  it('matches the C++ reference for all lengths 0..100 (and longer) and several seeds', () => {
    expect(fixtures.vectors.length).toBeGreaterThan(700);
    for (const v of fixtures.vectors) {
      expect(xxHash64(input.subarray(0, v.len), BigInt(v.seed)), `len ${v.len} seed ${v.seed}`).toBe(
        BigInt(v.hash),
      );
    }
  });

  it('matches the specification test vectors (Count-Min format spec 7.1, 7.2)', () => {
    expect(xxHash64(enc.encode(''), 0)).toBe(0xef46db3751d8e999n);
    expect(xxHash64(enc.encode('a'), 0)).toBe(0xd24ec4f1a98c6e5bn);
    expect(xxHash64(enc.encode('abc'), 0)).toBe(0x44bc2cf5ad770999n);
    expect(xxHash64(le64(0n), 9001)).toBe(0xd71d64972584a288n);
    expect(xxHash64(le64(1n), 9001)).toBe(0xefe8454a6499f311n);
    expect(xxHash64(le64(2n), 9001)).toBe(0x23819be21b1b1d9en);
    expect(xxHash64(le64(0n), 42)).toBe(0xb71b47ebda15746cn);
    expect(xxHash64(le64(1n), 42)).toBe(0x9ed50fd59358d232n);
    expect(xxHash64(le64(2n), 42)).toBe(0xd19fe30002b9a3cdn);
  });

  it('specialized 8-byte path equals the generic byte path', () => {
    const out1 = new Uint32Array(2);
    const out2 = new Uint32Array(2);
    const values = [0n, 1n, -1n, 0x8000000000000000n, 0x0123456789abcdefn, 9001n, -9001n];
    const seeds = [0n, 1n, 9001n, 0xffffffffffffffffn, 0x9e3779b185ebca87n];
    for (const v of values) {
      const b = le64(v);
      const u = BigInt.asUintN(64, v);
      for (const s of seeds) {
        const sHi = Number(s >> 32n);
        const sLo = Number(s & 0xffffffffn);
        xxHash64Words(b, 0, 8, sHi, sLo, out1);
        xxHash64Word64(Number(u >> 32n), Number(u & 0xffffffffn), sHi, sLo, out2);
        expect(Array.from(out2)).toEqual(Array.from(out1));
        // the split key round + finish gives the same hash
        const k = new Uint32Array(2);
        xxHash64Word64Key(Number(u >> 32n), Number(u & 0xffffffffn), k);
        xxHash64Word64Finish(k[1]!, k[0]!, sHi, sLo, out2);
        expect(Array.from(out2)).toEqual(Array.from(out1));
      }
    }
  });

  it('hashes a sub-range of a larger buffer', () => {
    const out = new Uint32Array(2);
    const big = new Uint8Array(400);
    big.set(input, 50);
    xxHash64Words(big, 50, 77, 0, 9001, out);
    const expected = xxHash64(input.subarray(0, 77), 9001);
    expect((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toBe(expected);
  });

  it('accepts number and negative bigint seeds', () => {
    expect(xxHash64(enc.encode('abc'), 0)).toBe(xxHash64(enc.encode('abc'), 0n));
    expect(xxHash64(enc.encode('abc'), -1n)).toBe(xxHash64(enc.encode('abc'), 0xffffffffffffffffn));
    expect(() => xxHash64(enc.encode('abc'), 1.5)).toThrow(RangeError);
  });
});
