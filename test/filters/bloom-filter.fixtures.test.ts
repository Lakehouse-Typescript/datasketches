/*
 * Fixture tests: filters serialized by the C++ reference (compat/cpp/filters_fixtures.cpp) and
 * by Java (compat/java/filters_fixtures.java) are read back, and the same filters built
 * here serialize to identical bytes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BloomFilter } from '../../src/filters/bloom-filter';

const DIR = join(import.meta.dirname, '../fixtures/filters');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, name)));

interface CaseInfo {
  capacity: number;
  numHashes: number;
  seed: string;
  isEmpty: boolean;
  bitsUsed: number;
  serializedSize: number;
  probeInts: boolean[];
  probeStrings: boolean[];
  probeDoubles: boolean[];
  toString: string;
}

const expected = JSON.parse(readFileSync(join(DIR, 'bloom_filter.json'), 'utf8')) as {
  cases: Record<string, CaseInfo>;
  suggest: { n: number; p: number; bits: number; hashesByP: number; hashesByBits: number }[];
};

const PROBE_STRINGS = ['a', 'b', 'apple', 'banana', 'été', 'x'];

/** Builds the TypeScript twin of each C++ case. */
function buildCpp(name: string): BloomFilter {
  switch (name) {
    case 'bf_empty':
      return BloomFilter.createBySize(1000, 3, 1234);
    case 'bf_empty_maxseed':
      return BloomFilter.createBySize(32769, 7, 0xffffffffffffffffn);
    case 'bf_basic_ops': {
      const bf = BloomFilter.createByAccuracy(5000, 0.01, 4897301548054n);
      for (let i = 0; i < 5000; i++) bf.queryAndUpdate(i);
      return bf;
    }
    case 'bf_types_dirty': {
      const bf = BloomFilter.createBySize(4096, 4, 0x123456789abcdef0n);
      bf.update('apple');
      bf.update('été');
      bf.update('');
      bf.update(-1);
      bf.update(-(2n ** 63n));
      bf.update(0xfffffffffffffff0n);
      bf.update(-7); // int32_t widens to int64
      bf.update(200); // uint8_t widens to uint64
      bf.update(2.5);
      bf.updateDouble(-0);
      bf.update(Infinity);
      bf.updateDouble(Math.fround(1.25)); // float widens to double
      const raw = new Uint8Array(35).map((_, i) => i + 1);
      bf.update(raw);
      bf.update(new Uint8Array(0));
      return bf;
    }
    case 'bf_small_print': {
      const bf = BloomFilter.createBySize(100, 2, 77);
      for (let i = 0; i < 10; i++) bf.queryAndUpdate(i);
      bf.queryAndUpdate('b');
      return bf;
    }
    case 'bf_union':
    case 'bf_intersect':
    case 'bf_invert': {
      const a = BloomFilter.createBySize(12288, 4, 555);
      const b = BloomFilter.createBySize(12288, 4, 555);
      for (let i = 0; i < 1000; i++) {
        a.queryAndUpdate(i);
        b.update(500 + i);
      }
      if (name === 'bf_union') a.union(b);
      else if (name === 'bf_intersect') a.intersect(b);
      else a.invert();
      return a;
    }
    default: {
      const m = /^bf_n(\d+)_h(\d+)$/.exec(name);
      if (!m) throw new Error(`unknown case ${name}`);
      const n = Number(m[1]);
      const bf = BloomFilter.createBySize(Math.max(n, 1000), Number(m[2]), 9001);
      for (let i = 0; i < n / 10; i++) bf.update(i);
      if (n > 0) bf.update(NaN);
      return bf;
    }
  }
}

function probes(bf: BloomFilter): Pick<CaseInfo, 'probeInts' | 'probeStrings' | 'probeDoubles'> {
  return {
    probeInts: Array.from({ length: 50 }, (_, i) => bf.query(i)),
    probeStrings: PROBE_STRINGS.map((s) => bf.query(s)),
    probeDoubles: Array.from({ length: 20 }, (_, i) => bf.query(0.5 + i)),
  };
}

describe('BloomFilter fixtures from C++', () => {
  for (const [name, info] of Object.entries(expected.cases)) {
    it(`${name}: deserializes with the reference values`, () => {
      const bytes = load(`${name}.sk`);
      expect(bytes.length).toBe(info.serializedSize);
      const bf = BloomFilter.deserialize(bytes);
      expect(bf.getCapacity()).toBe(info.capacity);
      expect(bf.getNumHashes()).toBe(info.numHashes);
      expect(bf.getSeed()).toBe(BigInt(info.seed));
      expect(bf.isEmpty()).toBe(info.isEmpty);
      expect(bf.getBitsUsed()).toBe(info.bitsUsed);
      expect(probes(bf)).toEqual({
        probeInts: info.probeInts,
        probeStrings: info.probeStrings,
        probeDoubles: info.probeDoubles,
      });
    });

    it(`${name}: the same filter built here is byte-identical, with the same summary`, () => {
      const bf = buildCpp(name);
      expect(bf.toString(name === 'bf_small_print')).toBe(info.toString);
      const bytes = bf.serialize();
      expect(bytes).toEqual(load(`${name}.sk`));
      expect(bf.getSerializedSizeBytes()).toBe(info.serializedSize);
      expect(bf.getBitsUsed()).toBe(info.bitsUsed);
    });
  }

  it('reproduces the exact counts of the C++ "basic operations" unit test', () => {
    const bf = buildCpp('bf_basic_ops');
    expect(bf.getBitsUsed()).toBe(24793);
    let found = 0;
    for (let i = 5000; i < bf.getCapacity(); i++) if (bf.query(i)) found++;
    expect(found).toBe(423);
  });

  it('parameter suggestions match C++', () => {
    for (const s of expected.suggest) {
      expect(BloomFilter.suggestNumFilterBits(s.n, s.p), `bits n=${s.n} p=${s.p}`).toBe(s.bits);
      expect(BloomFilter.suggestNumHashes(s.p), `hashes p=${s.p}`).toBe(s.hashesByP);
      if (s.bits > 0) expect(BloomFilter.suggestNumHashes(s.n, s.bits)).toBe(s.hashesByBits);
    }
  });
});

describe('BloomFilter fixtures from Java', () => {
  for (const n of [0, 10000, 100000]) {
    for (const h of [3, 5]) {
      it(`bf_n${n}_h${h}_java: reads, queries and rebuilds byte-identically`, () => {
        const bytes = load(`bf_n${n}_h${h}_java.sk`);
        const bf = BloomFilter.deserialize(bytes);
        expect(bf.isEmpty()).toBe(n === 0);
        expect(bf.isEmpty() || bf.getBitsUsed() > n / 10).toBe(true);
        for (let i = 0; i < n / 10; i++) expect(bf.query(i)).toBe(true);
        if (n > 0) expect(bf.query(NaN)).toBe(true);
        const twin = BloomFilter.createBySize(Math.max(n, 1000), h, 9001);
        for (let i = 0; i < n / 10; i++) twin.update(i);
        if (n > 0) twin.update(NaN);
        expect(twin.serialize()).toEqual(bytes);
      });
    }
  }

  it('bf_types_java: Java array overloads hash the little-endian bytes of the elements', () => {
    const bytes = load('bf_types_java.sk');
    const twin = BloomFilter.createBySize(4096, 4, 0x123456789abcdef0n);
    twin.update('apple');
    twin.update('été');
    twin.update('');
    twin.update(-1);
    twin.update(-(2n ** 63n));
    twin.update(2.5);
    twin.update(Infinity);
    twin.update(new Float64Array([-0])); // Java hashes the raw bits of -0.0
    twin.update(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    twin.update(new Uint16Array(['h'.charCodeAt(0), 'i'.charCodeAt(0), 0xe9])); // char[]
    twin.update(new Int16Array([-1, 2, 300]));
    twin.update(new Int32Array([1, -2, 3]));
    twin.update(new BigInt64Array([7n, -8n]));
    expect(twin.serialize()).toEqual(bytes);
    const bf = BloomFilter.deserialize(bytes);
    expect(bf.query('apple')).toBe(true);
    expect(bf.query(new Int32Array([1, -2, 3]))).toBe(true);
  });

  it('bf_query_and_update_java: an exact bit count is stored and verified', () => {
    const bytes = load('bf_query_and_update_java.sk');
    // Java createByAccuracy picks the number of hashes from the number of bits
    const numBits = BloomFilter.suggestNumFilterBits(1000, 0.02);
    const twin = BloomFilter.createBySize(numBits, BloomFilter.suggestNumHashes(1000, numBits), 321);
    for (let i = 0; i < 1000; i++) twin.queryAndUpdate(i);
    for (let i = 0; i < 50; i++) twin.queryAndUpdate(`s${i}`);
    expect(twin.serialize()).toEqual(bytes);
    const bf = BloomFilter.deserialize(bytes);
    expect(bf.getBitsUsed()).toBe(twin.getBitsUsed());
    for (let i = 0; i < 1000; i++) expect(bf.query(i)).toBe(true);
  });

  it('bf_empty_negseed_java: a negative Java seed reads as its unsigned 64-bit value', () => {
    const bytes = load('bf_empty_negseed_java.sk');
    const bf = BloomFilter.deserialize(bytes);
    expect(bf.isEmpty()).toBe(true);
    expect(bf.getSeed()).toBe(2n ** 64n - 5n);
    expect(bf.getNumHashes()).toBe(9);
    expect(bf.getCapacity()).toBe(640);
    expect(BloomFilter.createBySize(640, 9, -5n).serialize()).toEqual(bytes);
  });
});
