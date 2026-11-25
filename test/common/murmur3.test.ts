import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { computeSeedHash, murmurHash3, newHashWords, murmurHash3Word64 } from '../../src/common/murmur3';
import { hashBigInt, hashDouble, hashInt64Number, hashString, hashValue } from '../../src/common/hash';
import { seedToHiLo } from '../../src/common/seed';

interface Vector {
  kind: string;
  input: string;
  seed: string;
  h1: string;
  h2: string;
}
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/common/murmur3.json', import.meta.url), 'utf8'),
) as {
  vectors: Vector[];
  seedHashes: { seed: string; hash: number }[];
};

function fromHex(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

function int64Bytes(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, v, true);
  return b;
}

describe('MurmurHash3_x64_128', () => {
  it('matches the C++ reference on byte arrays of every tail length', () => {
    for (const v of fixture.vectors.filter((x) => x.kind === 'bytes')) {
      const h = murmurHash3(fromHex(v.input), BigInt(v.seed));
      expect(h.h1.toString(), `len=${v.input.length / 2} seed=${v.seed}`).toBe(v.h1);
      expect(h.h2.toString()).toBe(v.h2);
    }
  });

  it('matches the C++ reference on int64 values via every input path', () => {
    const out = newHashWords();
    const [sh, sl] = seedToHiLo(9001n);
    for (const v of fixture.vectors.filter((x) => x.kind === 'int64')) {
      const n = BigInt(v.input);
      const viaBytes = murmurHash3(int64Bytes(n), 9001n);
      expect(viaBytes.h1.toString()).toBe(v.h1);
      hashBigInt(n, sh, sl, out);
      expect(((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toString()).toBe(v.h1);
      expect(((BigInt(out[3]!) << 32n) | BigInt(out[2]!)).toString()).toBe(v.h2);
      if (n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER)) {
        hashInt64Number(Number(n), sh, sl, out);
        expect(((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toString()).toBe(v.h1);
        hashValue(Number(n), sh, sl, out);
        expect(((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toString()).toBe(v.h1);
      }
    }
  });

  it('computes seed hashes like the reference', () => {
    for (const s of fixture.seedHashes) expect(computeSeedHash(BigInt(s.seed))).toBe(s.hash);
    expect(computeSeedHash(9001)).toBe(0x93cc);
  });

  it('negative bigint seeds are taken modulo 2^64', () => {
    expect(computeSeedHash(-1n)).toBe(computeSeedHash(0xffffffffffffffffn));
  });
});

describe('value hashing', () => {
  const [sh, sl] = seedToHiLo(9001n);
  const words = (fn: (out: Uint32Array) => void): number[] => {
    const out = newHashWords();
    fn(out);
    return Array.from(out);
  };

  it('canonicalizes -0.0 and NaN like Java', () => {
    expect(words((o) => hashDouble(-0, sh, sl, o))).toEqual(words((o) => hashDouble(0, sh, sl, o)));
    const nanBits = new Uint8Array(8);
    new DataView(nanBits.buffer).setBigUint64(0, 0x7ff8000000000000n, true);
    const ref = murmurHash3(nanBits, 9001n);
    const out = newHashWords();
    hashDouble(NaN, sh, sl, out);
    expect((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toBe(ref.h1);
  });

  it('hashes non-integer numbers as doubles', () => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, 1.5, true);
    const ref = murmurHash3(b, 9001n);
    const out = newHashWords();
    expect(hashValue(1.5, sh, sl, out)).toBe(true);
    expect((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toBe(ref.h1);
  });

  it('hashes strings as UTF-8 and ignores empty input', () => {
    const s = 'héllo wörld 😀';
    const ref = murmurHash3(new TextEncoder().encode(s), 9001n);
    const out = newHashWords();
    expect(hashString(s, sh, sl, out)).toBe(true);
    expect((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toBe(ref.h1);
    expect(hashValue('', sh, sl, out)).toBe(false);
    expect(hashValue(new Uint8Array(0), sh, sl, out)).toBe(false);
  });

  it('hashes typed arrays by their bytes', () => {
    const ints = new Int32Array([1, 2, 3]);
    const ref = murmurHash3(new Uint8Array(ints.buffer), 9001n);
    const out = newHashWords();
    hashValue(ints, sh, sl, out);
    expect((BigInt(out[1]!) << 32n) | BigInt(out[0]!)).toBe(ref.h1);
  });

  it('rejects unsupported types and out-of-range bigints', () => {
    const out = newHashWords();
    expect(() => hashValue({} as never, sh, sl, out)).toThrow(TypeError);
    expect(() => hashValue(1n << 64n, sh, sl, out)).toThrow(RangeError);
  });

  it('specialized 8-byte path equals the generic path', () => {
    const out1 = newHashWords();
    const out2 = newHashWords();
    for (let i = 0; i < 1000; i++) {
      const hi = (Math.random() * 2 ** 32) >>> 0;
      const lo = (Math.random() * 2 ** 32) >>> 0;
      murmurHash3Word64(hi, lo, sh, sl, out1);
      const b = new Uint8Array(8);
      const dv = new DataView(b.buffer);
      dv.setUint32(0, lo, true);
      dv.setUint32(4, hi, true);
      const r = murmurHash3(b, 9001n);
      out2[0] = Number(r.h1 & 0xffffffffn);
      out2[1] = Number(r.h1 >> 32n);
      out2[2] = Number(r.h2 & 0xffffffffn);
      out2[3] = Number(r.h2 >> 32n);
      expect(Array.from(out1)).toEqual(Array.from(out2));
    }
  });
});

describe('int64 hashing of negative numbers', () => {
  it('matches the bigint path when the low word is zero (borrow into the high word)', () => {
    const [sh, sl] = seedToHiLo(9001n);
    const a = newHashWords();
    const b = newHashWords();
    const values = [
      -(2 ** 32),
      -(2 ** 33),
      -(2 ** 52),
      -(2 ** 53),
      -3 * 2 ** 32,
      -(2 ** 32) + 1,
      -(2 ** 32) - 1,
    ];
    for (const v of values) {
      hashInt64Number(v, sh, sl, a);
      hashBigInt(BigInt(v), sh, sl, b);
      expect(Array.from(a), String(v)).toEqual(Array.from(b));
    }
  });
});
