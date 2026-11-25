/*
 * Fixture tests against Java (compat/java/frequencies_fixtures.java): FrequentLongsSketch
 * images and string forms are rebuilt byte-identically with the same rows and summaries, and Java
 * FrequentItemsSketch<String> images are read with the same estimates.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StringSerDe } from '../../src/common/serde';
import { FrequentItemsErrorType, FrequentItemsSketch } from '../../src/frequencies/frequent-items-sketch';
import { FrequentLongsSketch } from '../../src/frequencies/frequent-longs-sketch';

const DIR = join(import.meta.dirname, '../fixtures/frequencies');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, name)));

type JsonRow = [string, number, number, number];
interface LongsCase {
  string: string;
  stringRoundTrip: string;
  bytesRoundTripDiffers: boolean;
  isEmpty: boolean;
  numActive: number;
  streamLength: number;
  maxError: number;
  curMapCap: number;
  maxMapCap: number;
  storageBytes: number;
  threshold: number;
  nfp: JsonRow[];
  nfn: JsonRow[];
  nfpT: JsonRow[];
  nfnT: JsonRow[];
  numRows: [number, number, number, number];
  toString: string;
  preamble: string;
}

const expected = JSON.parse(readFileSync(join(DIR, 'frequent_longs_java.json'), 'utf8')) as {
  longs: Record<string, LongsCase>;
  strings: Record<
    string,
    { streamLength: number; maxError: number; numActive: number; estimates: JsonRow[] }
  >;
};

/** Twin of FrequenciesGen.stream(): minstd LCG. */
function* stream(seed: number, n: number, range: number, shift: number): Generator<[bigint, number]> {
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 48271) % 2147483647;
    const r = BigInt(x % range);
    const k = (r * r * r) / BigInt(range * range) - BigInt(shift);
    x = (x * 48271) % 2147483647;
    yield [k, 1 + (x % 4)];
  }
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function bigPair(): [FrequentLongsSketch, FrequentLongsSketch] {
  const a = new FrequentLongsSketch({ lgMaxMapSize: 6 });
  const b = new FrequentLongsSketch({ lgMaxMapSize: 9 });
  for (const [k, w] of stream(99, 8000, 3000, 0)) {
    a.update(BigInt.asIntN(64, k * 3037000493n), w); // Java long multiplication wraps
    b.update(INT64_MIN + k, w);
  }
  a.update(INT64_MAX, 5);
  return [a, b];
}

function build(name: string): FrequentLongsSketch {
  let m = /^n(\d+)$/.exec(name);
  if (m) {
    const s = new FrequentLongsSketch({ lgMaxMapSize: 6 });
    for (let i = 1; i <= Number(m[1]); i++) s.update(i);
    return s;
  }
  m = /^skewed_lg(\d+)$/.exec(name);
  if (m) {
    const lg = Number(m[1]);
    const s = new FrequentLongsSketch({ lgMaxMapSize: lg });
    for (const [k, w] of stream(11 + lg, 30000, 5000, 100)) s.update(k, w);
    return s;
  }
  switch (name) {
    case 'purged': {
      const s = new FrequentLongsSketch({ lgMaxMapSize: 8 });
      for (let i = 0; i < 193; i++) s.update(BigInt(i));
      return s;
    }
    case 'big_a':
      return bigPair()[0];
    case 'big_b':
      return bigPair()[1];
    case 'merged': {
      const [a, b] = bigPair();
      a.merge(b);
      return a;
    }
    default:
      throw new Error(`unknown case ${name}`);
  }
}

const rows = (s: FrequentLongsSketch, t: FrequentItemsErrorType, threshold?: number) => {
  const r = s.getFrequentItems(t, threshold);
  return {
    count: r.length,
    first: r.slice(0, 40).map((x) => [String(x.item), x.estimate, x.lowerBound, x.upperBound]),
  };
};

describe('FrequentLongsSketch fixtures from Java', () => {
  for (const [name, info] of Object.entries(expected.longs)) {
    it(`${name}: byte-identical image and string form, same rows and summaries`, () => {
      const s = build(name);
      const bytes = load(`fl_${name}_java.sk`);
      expect(s.serialize()).toEqual(bytes);
      expect(s.serializeToString()).toBe(info.string);
      expect(s.isEmpty()).toBe(info.isEmpty);
      expect(s.getNumActiveItems()).toBe(info.numActive);
      expect(s.getStreamLength()).toBe(info.streamLength);
      expect(s.getTotalWeight()).toBe(info.streamLength);
      expect(s.getMaximumError()).toBe(info.maxError);
      expect(s.getCurrentMapCapacity()).toBe(info.curMapCap);
      expect(s.getMaximumMapCapacity()).toBe(info.maxMapCap);
      expect(s.getStorageBytes()).toBe(info.storageBytes);
      expect(s.getSerializedSizeBytes()).toBe(bytes.length);
      const nfp = FrequentItemsErrorType.NO_FALSE_POSITIVES;
      const nfn = FrequentItemsErrorType.NO_FALSE_NEGATIVES;
      const all = [rows(s, nfp), rows(s, nfn), rows(s, nfp, info.threshold), rows(s, nfn, info.threshold)];
      expect(all.map((r) => r.count)).toEqual(info.numRows);
      expect(all.map((r) => r.first)).toEqual([info.nfp, info.nfn, info.nfpT, info.nfnT]);
      if (info.toString !== '') expect(s.toString()).toBe(info.toString);
      expect(FrequentLongsSketch.preambleToString(bytes)).toBe(info.preamble);
    });

    it(`${name}: deserializes the image and the string form`, () => {
      const bytes = load(`fl_${name}_java.sk`);
      const d = FrequentLongsSketch.deserialize(bytes);
      const f = FrequentLongsSketch.fromString(info.string);
      const s = build(name);
      for (const x of [d, f]) {
        expect(x.isEmpty()).toBe(info.isEmpty);
        expect(x.getNumActiveItems()).toBe(info.numActive);
        expect(x.getStreamLength()).toBe(info.streamLength);
        expect(x.getMaximumError()).toBe(info.maxError);
        for (const row of s) {
          expect(x.getEstimate(row.item)).toBe(row.estimate);
          expect(x.getLowerBound(row.item)).toBe(row.lowerBound);
          expect(x.getUpperBound(row.item)).toBe(row.upperBound);
        }
      }
      // reading an image back may lay the map out differently, exactly as in Java
      expect(f.serializeToString()).toBe(info.stringRoundTrip);
      expect(d.serialize()).toEqual(info.bytesRoundTripDiffers ? load(`fl_${name}_rt_java.sk`) : bytes);
    });
  }
});

describe('Java FrequentItemsSketch<String> images', () => {
  for (const [name, info] of Object.entries(expected.strings)) {
    it(`fi_string_${name}_java: read with Java's estimates`, () => {
      const s = FrequentItemsSketch.deserialize(load(`fi_string_${name}_java.sk`), {
        serde: new StringSerDe(),
      });
      expect(s.getTotalWeight()).toBe(info.streamLength);
      expect(s.getMaximumError()).toBe(info.maxError);
      expect(s.getNumActiveItems()).toBe(info.numActive);
      for (const [item, est, lb, ub] of info.estimates) {
        expect([s.getEstimate(item), s.getLowerBound(item), s.getUpperBound(item)]).toEqual([est, lb, ub]);
      }
    });
  }
});
