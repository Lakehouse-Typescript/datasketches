/*
 * Bloom filter compatibility: filters serialized here are read by the C++ reference
 * (compat/cpp/filters_verify.cpp, compiled with g++ against datasketches-cpp located via
 * $DATASKETCHES_CPP). Python 5.2 has no Bloom filter, so C++ is the oracle. Skipped when no
 * checkout or g++ is available.
 */
import { describe, expect, it } from 'vitest';
import { BloomFilter } from '../src/filters/index';
import { compileCpp, cppAvailable, runJson } from '../test/filters/cpp-toolchain';
import { tempDir, writeSketch } from './helpers';

interface Verified {
  file: string;
  ok: boolean;
  error?: string;
  capacity: number;
  numHashes: number;
  seed: string;
  isEmpty: boolean;
  bitsUsed: number;
  probeInts: boolean[];
  probeStrings: boolean[];
  probeDoubles: boolean[];
  reserialized: string;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function cases(): [string, BloomFilter][] {
  const out: [string, BloomFilter][] = [];
  out.push(['empty', BloomFilter.createBySize(1000, 3, 1234)]);
  out.push(['empty_random_seed', BloomFilter.createByAccuracy(500, 0.05)]);
  for (const [n, fpp, seed] of [
    [100, 0.01, 1n],
    [1000, 0.05, 0xfedcba9876543210n],
    [20000, 0.001, 9001n],
  ] as const) {
    const bf = BloomFilter.createByAccuracy(n, fpp, seed);
    for (let i = 0; i < n; i += 2) bf.update(i);
    for (let i = 0; i < 100; i += 3) bf.update(`s${i}`);
    for (let i = 0; i < 100; i += 5) bf.updateDouble(0.5 + i);
    out.push([`dirty_${n}`, bf]);
    const q = bf.copy();
    q.getBitsUsed(); // clean count
    out.push([`clean_${n}`, q]);
  }
  const qa = BloomFilter.createBySize(9999, 6, -77n);
  for (let i = 0; i < 150; i++) qa.queryAndUpdate(i * 7);
  qa.queryAndUpdate(new Uint8Array([1, 2, 3]));
  out.push(['query_and_update', qa]);
  const u = BloomFilter.createBySize(2048, 3, 5);
  const v = BloomFilter.createBySize(2048, 3, 5);
  for (let i = 0; i < 100; i++) {
    u.update(i);
    v.update(i + 50);
  }
  const uu = u.copy();
  uu.union(v);
  out.push(['union', uu]);
  const ii = u.copy();
  ii.intersect(v);
  out.push(['intersect', ii]);
  const inv = u.copy();
  inv.invert();
  out.push(['invert', inv]);
  return out;
}

describe.skipIf(!cppAvailable())('Bloom filter: TypeScript -> C++', () => {
  it('C++ reads every filter with the same contents, queries and re-serialization', () => {
    const exe = compileCpp('filters_verify.cpp', ['common/include', 'filters/include']);
    const dir = tempDir('ds-bloom-');
    const filters = cases();
    const files = filters.map(([name, bf]) => writeSketch(dir, `${name}.sk`, bf.serialize()));
    const results = runJson<Verified[]>(exe, files);
    expect(results.length).toBe(filters.length);
    results.forEach((r, i) => {
      const [name, bf] = filters[i]!;
      expect(r.ok, `${name}: ${r.error}`).toBe(true);
      expect(r.capacity).toBe(bf.getCapacity());
      expect(r.numHashes).toBe(bf.getNumHashes());
      expect(BigInt(r.seed)).toBe(bf.getSeed());
      expect(r.isEmpty, name).toBe(bf.isEmpty());
      expect(r.bitsUsed).toBe(bf.getBitsUsed());
      expect(r.probeInts).toEqual(Array.from({ length: 200 }, (_, k) => bf.query(k)));
      expect(r.probeStrings).toEqual(Array.from({ length: 100 }, (_, k) => bf.query(`s${k}`)));
      expect(r.probeDoubles).toEqual(Array.from({ length: 100 }, (_, k) => bf.queryDouble(0.5 + k)));
      // C++ and TypeScript both recount the bits on deserialization
      expect(r.reserialized, name).toBe(hex(BloomFilter.deserialize(bf.serialize()).serialize()));
    });
  });

  it('C++ rejects the same corrupt images as TypeScript', () => {
    const exe = compileCpp('filters_verify.cpp', ['common/include', 'filters/include']);
    const dir = tempDir('ds-bloom-bad-');
    const bf = BloomFilter.createBySize(640, 3, 1);
    bf.update('x');
    const good = bf.serialize();
    const badCount = good.slice();
    badCount[24] = 1;
    badCount.fill(0, 25, 32);
    const badFamily = good.slice();
    badFamily[2] = 20;
    const files = [writeSketch(dir, 'count.sk', badCount), writeSketch(dir, 'family.sk', badFamily)];
    const results = runJson<Verified[]>(exe, files);
    for (const r of results) expect(r.ok).toBe(false);
    expect(() => BloomFilter.deserialize(badCount)).toThrow();
    expect(() => BloomFilter.deserialize(badFamily)).toThrow();
  });
});
