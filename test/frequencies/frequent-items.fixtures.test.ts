/*
 * Fixture tests against the C++ reference (compat/cpp/frequencies_fixtures.cpp, GNU libstdc++):
 * images are read back with the reference values, and the same sketches built here (with the
 * default hashers, which reproduce libstdc++ std::hash) are byte-identical, list frequent items
 * in the same order and print the same summary. Also checks the std::sort tie order.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Float64SerDe, Int64NumberSerDe, Int64SerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { cppHeapSort, cppSort } from '../../src/frequencies/cpp-sort';
import {
  FrequentItemsErrorType,
  FrequentItemsSketch,
  type FrequentItemsRow,
} from '../../src/frequencies/frequent-items-sketch';
import { cppDoubleHasher, type FrequentItemsHasher } from '../../src/frequencies/item-hashers';

const DIR = join(import.meta.dirname, '../fixtures/frequencies');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, name)));

type JsonRow = [string | number, number, number, number];
interface CaseInfo {
  size: number;
  isEmpty: boolean;
  numActive: number;
  totalWeight: number;
  maxError: number;
  epsilon: number;
  threshold: number;
  nfp: JsonRow[];
  nfn: JsonRow[];
  nfpT: JsonRow[];
  nfnT: JsonRow[];
  toString: string;
}

const expected = JSON.parse(readFileSync(join(DIR, 'frequent_items_cpp.json'), 'utf8')) as {
  cases: Record<string, CaseInfo>;
  sort: { keys: number[]; order: number[]; heapOrder: number[] }[];
};

/** Twin of the C++ generator's LCG and skewed stream. */
class Lcg {
  private x: bigint;
  constructor(seed: number) {
    this.x = BigInt(seed);
  }
  next(): number {
    this.x = BigInt.asUintN(64, this.x * 6364136223846793005n + 1442695040888963407n);
    return Number(this.x >> 33n);
  }
  skewed(range: number): number {
    const r = BigInt(this.next() % range);
    return Number((r * r * r) / BigInt(range * range));
  }
}

interface Built<T> {
  sketch: FrequentItemsSketch<T>;
  serde: SerDe<T>;
  hasher?: FrequentItemsHasher<T>;
  weightType?: 'uint64' | 'float64';
  toItem: (s: string | number) => T;
}

function longs(n: number): Built<bigint> {
  const sketch = new FrequentItemsSketch<bigint>({ lgMaxMapSize: 6 });
  for (let i = 1; i <= n; i++) sketch.update(BigInt(i));
  return { sketch, serde: new Int64SerDe(), toItem: (s) => BigInt(s) };
}

function strings(n: number): Built<string> {
  const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 6 });
  for (let i = 1; i <= n; i++) sketch.update(String(i));
  return { sketch, serde: new StringSerDe(), toItem: (s) => String(s) };
}

function skewedStrings(): [FrequentItemsSketch<string>, FrequentItemsSketch<string>] {
  const a = new FrequentItemsSketch<string>({ lgMaxMapSize: 7 });
  const b = new FrequentItemsSketch<string>({ lgMaxMapSize: 5 });
  const g = new Lcg(7);
  for (let i = 0; i < 30000; i++) {
    const item = `item${g.skewed(2000)}`;
    if (i % 3 === 0) b.update(item, 2);
    else a.update(item);
  }
  return [a, b];
}

function build(name: string): Built<unknown> {
  let m = /^fi_long_n(\d+)$/.exec(name);
  if (m) return longs(Number(m[1])) as Built<unknown>;
  m = /^fi_string_n(\d+)$/.exec(name);
  if (m) return strings(Number(m[1])) as Built<unknown>;
  const str = { serde: new StringSerDe(), toItem: (s: string | number) => String(s) };
  switch (name) {
    case 'fi_long_purged': {
      const sketch = new FrequentItemsSketch<bigint>({ lgMaxMapSize: 8 });
      for (let i = 1; i <= 193; i++) sketch.update(BigInt(i));
      return { sketch, serde: new Int64SerDe(), toItem: (s) => BigInt(s) } as Built<unknown>;
    }
    case 'fi_long_skewed': {
      // numbers with Int64NumberSerDe: integral numbers hash like int64
      const sketch = new FrequentItemsSketch<number>({ lgMaxMapSize: 5, lgStartMapSize: 4 });
      const g = new Lcg(1);
      for (let i = 0; i < 20000; i++) {
        const item = g.skewed(500) - 50;
        sketch.update(item, 1 + (g.next() % 3));
      }
      return { sketch, serde: new Int64NumberSerDe(), toItem: (s) => Number(s) } as Built<unknown>;
    }
    case 'fi_string_utf8': {
      const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 6 });
      ['абвгд', 'еёжзи', 'йклмн', 'опрст', 'уфхцч', 'шщъыь', 'эюя'].forEach((s, i) =>
        sketch.update(s, i + 1),
      );
      return { sketch, ...str } as Built<unknown>;
    }
    case 'fi_string_skewed_a':
      return { sketch: skewedStrings()[0], ...str } as Built<unknown>;
    case 'fi_string_skewed_b':
      return { sketch: skewedStrings()[1], ...str } as Built<unknown>;
    case 'fi_string_merged': {
      const [a, b] = skewedStrings();
      a.merge(b);
      return { sketch: a, ...str } as Built<unknown>;
    }
    case 'fi_double_weighted': {
      const sketch = new FrequentItemsSketch<number>({
        lgMaxMapSize: 4,
        hasher: cppDoubleHasher,
        weightType: 'float64',
      });
      const g = new Lcg(3);
      for (let i = 0; i < 3000; i++) sketch.update(g.skewed(300) * 0.25 - 10.0, 0.5 + (g.next() % 8) * 0.125);
      sketch.update(0.0, 3.0);
      sketch.update(-0.0, 1.5);
      return {
        sketch,
        serde: new Float64SerDe(),
        hasher: cppDoubleHasher,
        weightType: 'float64',
        toItem: (s) => Number(s),
      } as Built<unknown>;
    }
    default:
      throw new Error(`unknown case ${name}`);
  }
}

const toJson = (rows: FrequentItemsRow<unknown>[]): JsonRow[] =>
  rows.map((r) => [
    typeof r.item === 'bigint' ||
    (typeof r.item === 'number' && Number.isInteger(r.item) && !Object.is(r.item, -0))
      ? String(r.item)
      : (r.item as string | number),
    r.estimate,
    r.lowerBound,
    r.upperBound,
  ]);

function normalize(rows: JsonRow[], numeric: boolean): JsonRow[] {
  // the C++ generator prints double items as numbers and other items as strings
  return numeric ? rows.map(([i, e, l, u]) => [Number(i), e, l, u]) : rows;
}

function checkSketch(name: string, s: FrequentItemsSketch<unknown>, info: CaseInfo): void {
  const numeric = name === 'fi_double_weighted';
  expect(s.isEmpty()).toBe(info.isEmpty);
  expect(s.getNumActiveItems()).toBe(info.numActive);
  expect(s.getTotalWeight()).toBe(info.totalWeight);
  expect(s.getMaximumError()).toBe(info.maxError);
  expect(s.getEpsilon()).toBe(info.epsilon);
  const nfp = FrequentItemsErrorType.NO_FALSE_POSITIVES;
  const nfn = FrequentItemsErrorType.NO_FALSE_NEGATIVES;
  expect(normalize(toJson(s.getFrequentItems(nfp)), numeric)).toEqual(info.nfp);
  expect(normalize(toJson(s.getFrequentItems(nfn)), numeric)).toEqual(info.nfn);
  expect(normalize(toJson(s.getFrequentItems(nfp, info.threshold)), numeric)).toEqual(info.nfpT);
  expect(normalize(toJson(s.getFrequentItems(nfn, info.threshold)), numeric)).toEqual(info.nfnT);
}

describe('FrequentItemsSketch fixtures from C++', () => {
  for (const [name, info] of Object.entries(expected.cases)) {
    it(`${name}: the sketch built here is byte-identical, with the same rows and summary`, () => {
      const b = build(name);
      const bytes = b.sketch.serialize(b.serde);
      expect(bytes).toEqual(load(`${name}_cpp.sk`));
      expect(b.sketch.getSerializedSizeBytes(b.serde)).toBe(info.size);
      checkSketch(name, b.sketch, info);
      expect(b.sketch.toString(true)).toBe(info.toString);
    });

    it(`${name}: deserializes with the reference values`, () => {
      const b = build(name);
      const opts: Parameters<typeof FrequentItemsSketch.deserialize<unknown>>[1] = { serde: b.serde };
      if (b.hasher) opts.hasher = b.hasher;
      if (b.weightType) opts.weightType = b.weightType;
      const s = FrequentItemsSketch.deserialize(load(`${name}_cpp.sk`), opts);
      expect(s.getTotalWeight()).toBe(info.totalWeight);
      expect(s.getMaximumError()).toBe(info.maxError);
      expect(s.getNumActiveItems()).toBe(info.numActive);
      expect(s.isEmpty()).toBe(info.isEmpty);
      // every tracked item has the same bounds as in the sketch built here
      for (const row of b.sketch) {
        expect(s.getLowerBound(row.item)).toBe(row.lowerBound);
        expect(s.getUpperBound(row.item)).toBe(row.upperBound);
        expect(s.getEstimate(row.item)).toBe(row.estimate);
      }
      for (const [item, est, lb, ub] of info.nfn) {
        const x = b.toItem(item);
        expect(s.getEstimate(x)).toBe(est);
        expect(s.getLowerBound(x)).toBe(lb);
        expect(s.getUpperBound(x)).toBe(ub);
      }
    });
  }
});

describe('libstdc++ std::sort reproduction', () => {
  it('orders equivalent elements exactly like std::sort and std::partial_sort', () => {
    expect(expected.sort.length).toBeGreaterThan(50);
    for (const v of expected.sort) {
      const a = v.keys.map((k, i) => ({ k, i }));
      cppSort(a, (x, y) => x.k > y.k);
      expect(a.map((e) => e.i)).toEqual(v.order);
      const h = v.keys.map((k, i) => ({ k, i }));
      cppHeapSort(h, (x, y) => x.k > y.k);
      expect(h.map((e) => e.i)).toEqual(v.heapOrder);
    }
  });

  it('sorts correctly, including adversarial and degenerate inputs', () => {
    const inputs: number[][] = [
      [],
      [1],
      Array.from({ length: 1000 }, (_, i) => i),
      Array.from({ length: 1000 }, (_, i) => 1000 - i),
      Array.from({ length: 1000 }, () => 7),
      Array.from({ length: 999 }, (_, i) => (i % 2 === 0 ? i : 999 - i)),
      Array.from({ length: 5000 }, (_, i) => (i * 7919) % 104729),
    ];
    for (const input of inputs) {
      const a = input.slice();
      cppSort(a, (x, y) => x < y);
      expect(a).toEqual(input.slice().sort((x, y) => x - y));
      const h = input.slice();
      cppHeapSort(h, (x, y) => x < y);
      expect(h).toEqual(a);
    }
  });
});
