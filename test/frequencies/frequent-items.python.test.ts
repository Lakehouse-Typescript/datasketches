/*
 * Fixture tests against Python 5.2 (compat/python/frequencies_fixtures.py): frequent_strings_sketch
 * (std::hash<std::string>) and the generic frequent_items_sketch of small non-negative ints (whose
 * Python hash is the identity) are rebuilt here byte-identically, with the same rows and summary.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Int64NumberSerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { FrequentItemsErrorType, FrequentItemsSketch } from '../../src/frequencies/frequent-items-sketch';

const DIR = join(import.meta.dirname, '../fixtures/frequencies');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, name)));

interface PyCase {
  size: number;
  isEmpty: boolean;
  numActive: number;
  totalWeight: number;
  maxError: number;
  epsilon: number;
  threshold: number;
  nfp: [string, number, number, number][];
  nfn: [string, number, number, number][];
  toString: string;
}

const expected = JSON.parse(readFileSync(join(DIR, 'frequent_items_py.json'), 'utf8')) as Record<
  string,
  PyCase
>;

/** Twin of stream() in the Python generator. */
function* stream(seed: number, n: number, range: number): Generator<[number, number]> {
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 48271) % 2147483647;
    const r = BigInt(x % range);
    const k = Number((r * r * r) / BigInt(range * range));
    x = (x * 48271) % 2147483647;
    yield [k, 1 + (x % 4)];
  }
}

function strings(seed: number, lg: number, n: number, range: number, fmt: (k: number) => string) {
  const s = new FrequentItemsSketch<string>({ lgMaxMapSize: lg });
  for (const [k, w] of stream(seed, n, range)) s.update(fmt(k), w);
  return s;
}

function build(name: string): [FrequentItemsSketch<unknown>, SerDe<unknown>] {
  const str = new StringSerDe() as SerDe<unknown>;
  const ints = new Int64NumberSerDe() as SerDe<unknown>;
  const skewed = (): FrequentItemsSketch<string> => strings(1, 5, 20000, 1000, (k) => `w${k}`);
  const utf8 = (): FrequentItemsSketch<string> => strings(2, 6, 5000, 300, (k) => `été-${k}-😀`);
  switch (name) {
    case 'strings_skewed':
      return [skewed() as FrequentItemsSketch<unknown>, str];
    case 'strings_utf8':
      return [utf8() as FrequentItemsSketch<unknown>, str];
    case 'strings_merged': {
      const s = skewed();
      s.merge(utf8());
      return [s as FrequentItemsSketch<unknown>, str];
    }
    case 'strings_empty':
      return [new FrequentItemsSketch<unknown>({ lgMaxMapSize: 3 }), str];
    case 'ints_skewed': {
      const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 5 });
      for (const [k, w] of stream(3, 20000, 1000)) s.update(k, w);
      return [s as FrequentItemsSketch<unknown>, ints];
    }
    case 'ints_exact': {
      const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 4 });
      for (let i = 1; i < 12; i++) s.update(i, i);
      return [s as FrequentItemsSketch<unknown>, ints];
    }
    default:
      throw new Error(`unknown case ${name}`);
  }
}

describe('FrequentItemsSketch fixtures from Python', () => {
  for (const [name, info] of Object.entries(expected)) {
    it(`${name}: rebuilt byte-identically, with the same rows and summary, and read back`, () => {
      const [s, serde] = build(name);
      const bytes = load(`fi_py_${name}.sk`);
      expect(s.serialize(serde)).toEqual(bytes);
      expect(s.getSerializedSizeBytes(serde)).toBe(info.size);
      expect(s.isEmpty()).toBe(info.isEmpty);
      expect(s.getNumActiveItems()).toBe(info.numActive);
      expect(s.getTotalWeight()).toBe(info.totalWeight);
      expect(s.getMaximumError()).toBe(info.maxError);
      expect(s.getEpsilon()).toBe(info.epsilon);
      const asJson = (t: FrequentItemsErrorType) =>
        s
          .getFrequentItems(t, info.threshold)
          .map((r) => [String(r.item), r.estimate, r.lowerBound, r.upperBound]);
      expect(asJson(FrequentItemsErrorType.NO_FALSE_POSITIVES)).toEqual(info.nfp);
      expect(asJson(FrequentItemsErrorType.NO_FALSE_NEGATIVES)).toEqual(info.nfn);
      expect(s.toString(true)).toBe(info.toString);

      const d = FrequentItemsSketch.deserialize(bytes, { serde });
      expect(d.getTotalWeight()).toBe(info.totalWeight);
      expect(d.getMaximumError()).toBe(info.maxError);
      expect(d.getNumActiveItems()).toBe(info.numActive);
      for (const [item, est, lb, ub] of info.nfn) {
        const x = name.startsWith('ints') ? Number(item) : item;
        expect([d.getEstimate(x), d.getLowerBound(x), d.getUpperBound(x)]).toEqual([est, lb, ub]);
      }
    });
  }
});
