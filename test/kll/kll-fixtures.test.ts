/*
 * Fixture tests: sketches serialized by the reference C++ implementation (compat/cpp/kll_fixtures.cpp)
 * and by Java deserialize here with identical query results, and exact-mode sketches built here from
 * the same input serialize to identical bytes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { numberComparator, stringComparator } from '../../src/common/comparator';
import { Xoshiro128Random } from '../../src/common/random';
import { Int64NumberSerDe, StringSerDe } from '../../src/common/serde';
import {
  KllDoublesSketch,
  KllFloatsSketch,
  KllIntsSketch,
  KllSketch,
  type KllSketchBase,
} from '../../src/kll/index';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'kll');

type Item = number | string;

interface Case {
  file: string;
  sorted_file?: string;
  type: 'float' | 'double' | 'int' | 'string';
  mode: 'exact' | 'heavy' | 'estimation';
  input?: { k: number; n?: number; weight_mod?: number; n2?: number; weight?: number };
  serialized_size: number;
  n: number;
  k: number;
  num_retained: number;
  is_empty: boolean;
  is_estimation_mode: boolean;
  normalized_rank_error: number;
  normalized_rank_error_pmf: number;
  min?: Item;
  max?: Item;
  probes?: Item[];
  quantile_ranks?: number[];
  ranks_inclusive?: number[];
  ranks_exclusive?: number[];
  quantiles_inclusive?: Item[];
  quantiles_exclusive?: Item[];
  cdf_inclusive?: number[];
  cdf_exclusive?: number[];
  pmf_inclusive?: number[];
  pmf_exclusive?: number[];
  sorted_view?: [Item, number][];
}

// deterministic inputs, mirrored from compat/cpp/kll_fixtures.cpp
export function inputDouble(i: number): number {
  return ((i * 7919) % 10007) / 3 - 1000;
}
export function inputFloat(i: number): number {
  return Math.fround(inputDouble(i));
}
export function inputInt(i: number): number {
  return ((i * 7919) % 10007) - 5000;
}
export function inputString(i: number): string {
  return (i % 3 === 0 ? 'ké' : 'k') + String((i * 7919) % 10007);
}

const serde = new StringSerDe();

function newSketch(type: Case['type'], k: number): KllSketchBase<Item> {
  const random = new Xoshiro128Random(1);
  switch (type) {
    case 'float':
      return new KllFloatsSketch({ k, random }) as KllSketchBase<Item>;
    case 'double':
      return new KllDoublesSketch({ k, random }) as KllSketchBase<Item>;
    case 'int':
      return new KllIntsSketch({ k, random }) as KllSketchBase<Item>;
    case 'string':
      return new KllSketch<string>({ k, comparator: stringComparator, random }) as KllSketchBase<Item>;
  }
}

function input(type: Case['type'], i: number): Item {
  switch (type) {
    case 'float':
      return inputFloat(i);
    case 'double':
      return inputDouble(i);
    case 'int':
      return inputInt(i);
    case 'string':
      return inputString(i);
  }
}

function serialize(sketch: KllSketchBase<Item>): Uint8Array {
  if (sketch instanceof KllSketch) return (sketch as KllSketch<string>).serialize(serde);
  return (sketch as KllDoublesSketch).serialize();
}

function serializedSize(sketch: KllSketchBase<Item>): number {
  if (sketch instanceof KllSketch) return (sketch as KllSketch<string>).getSerializedSizeBytes(serde);
  return (sketch as KllDoublesSketch).getSerializedSizeBytes();
}

function deserialize(type: Case['type'], bytes: Uint8Array): KllSketchBase<Item> {
  switch (type) {
    case 'float':
      return KllFloatsSketch.deserialize(bytes) as KllSketchBase<Item>;
    case 'double':
      return KllDoublesSketch.deserialize(bytes) as KllSketchBase<Item>;
    case 'int':
      return KllIntsSketch.deserialize(bytes) as KllSketchBase<Item>;
    case 'string':
      return KllSketch.deserialize(bytes, { serde, comparator: stringComparator }) as KllSketchBase<Item>;
  }
}

function read(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function checkQueries(sketch: KllSketchBase<Item>, c: Case): void {
  expect(sketch.getN()).toBe(c.n);
  expect(sketch.getK()).toBe(c.k);
  expect(sketch.getNumRetained()).toBe(c.num_retained);
  expect(sketch.isEmpty()).toBe(c.is_empty);
  expect(sketch.isEstimationMode()).toBe(c.is_estimation_mode);
  expect(sketch.getNormalizedRankError(false)).toBe(c.normalized_rank_error);
  expect(sketch.getNormalizedRankError(true)).toBe(c.normalized_rank_error_pmf);
  if (c.is_empty) {
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getQuantile(0.5)).toThrow(Error);
    return;
  }
  expect(sketch.getMinItem()).toBe(c.min);
  expect(sketch.getMaxItem()).toBe(c.max);
  const probes = c.probes!;
  expect(probes.map((p) => sketch.getRank(p))).toEqual(c.ranks_inclusive);
  expect(probes.map((p) => sketch.getRank(p, false))).toEqual(c.ranks_exclusive);
  expect(sketch.getRanks(probes)).toEqual(c.ranks_inclusive);
  expect(sketch.getRanks(probes, false)).toEqual(c.ranks_exclusive);
  expect(c.quantile_ranks!.map((r) => sketch.getQuantile(r))).toEqual(c.quantiles_inclusive);
  expect(c.quantile_ranks!.map((r) => sketch.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
  expect(sketch.getQuantiles(c.quantile_ranks!)).toEqual(c.quantiles_inclusive);
  expect(sketch.getCDF(probes)).toEqual(c.cdf_inclusive);
  expect(sketch.getCDF(probes, false)).toEqual(c.cdf_exclusive);
  expect(sketch.getPMF(probes)).toEqual(c.pmf_inclusive);
  expect(sketch.getPMF(probes, false)).toEqual(c.pmf_exclusive);
  if (c.sorted_view) {
    const view = [...sketch.getSortedView()].map((e) => [e.item, e.cumulativeWeight]);
    expect(view).toEqual(c.sorted_view);
  }
  let totalWeight = 0;
  let count = 0;
  for (const { weight } of sketch) {
    totalWeight += weight;
    count++;
  }
  expect(totalWeight).toBe(c.n);
  expect(count).toBe(c.num_retained);
}

const fixture = JSON.parse(readFileSync(join(FIXTURES, 'kll_cpp.json'), 'utf8')) as { cases: Case[] };

describe('KLL fixtures from C++ (deserialize and query)', () => {
  for (const c of fixture.cases) {
    it(c.file, () => {
      const bytes = read(c.file);
      const sketch = deserialize(c.type, bytes);
      expect(serializedSize(sketch)).toBe(c.serialized_size);
      // a deserialized sketch serializes back to the same bytes
      expect(serialize(sketch)).toEqual(bytes);
      checkQueries(sketch, c);
    });
  }
});

describe('KLL fixtures from C++ (rebuild exact mode byte-identically)', () => {
  for (const c of fixture.cases.filter((x) => x.mode !== 'estimation')) {
    it(c.file, () => {
      const { k } = c.input!;
      const sketch = newSketch(c.type, k);
      if (c.mode === 'heavy') {
        sketch.update(input(c.type, 1));
        sketch.update(input(c.type, 2), c.input!.weight!);
      } else {
        const n = c.input!.n!;
        const weightMod = c.input!.weight_mod!;
        for (let i = 0; i < n; i++) {
          if (weightMod > 0) sketch.update(input(c.type, i), 1 + (i % weightMod));
          else sketch.update(input(c.type, i));
        }
        if (c.input!.n2! > 0) {
          const other = newSketch(c.type, k);
          for (let i = n; i < n + c.input!.n2!; i++) other.update(input(c.type, i));
          sketch.merge(other);
        }
      }
      expect(serialize(sketch)).toEqual(read(c.file));
      expect(serializedSize(sketch)).toBe(c.serialized_size);
      checkQueries(sketch, c); // sorts level zero like the reference
      if (c.sorted_file) expect(serialize(sketch)).toEqual(read(c.sorted_file));
    });
  }
});

describe('KLL fixtures from Java', () => {
  it('deserializes the single-item sketches of serial version 1', () => {
    const f = KllFloatsSketch.deserialize(read('kll_sketch_float_one_item_v1.sk'));
    expect(f.isEmpty()).toBe(false);
    expect(f.isEstimationMode()).toBe(false);
    expect(f.getN()).toBe(1);
    expect(f.getNumRetained()).toBe(1);
    expect(f.getMinItem()).toBe(1);
    expect(f.getMaxItem()).toBe(1);
    expect(f.getQuantile(0.5)).toBe(1);
    expect(f.getRank(1)).toBe(1);
    const d = KllDoublesSketch.deserialize(read('kll_sketch_double_one_item_v1.sk'));
    expect(d.getN()).toBe(1);
    expect(d.getNumRetained()).toBe(1);
    expect(d.getMinItem()).toBe(1);
    expect(d.getMaxItem()).toBe(1);
    // re-serialized in the current single-item form, like the reference
    const single = new KllDoublesSketch();
    single.update(1);
    expect(d.serialize()).toEqual(single.serialize());
  });

  interface JavaCase {
    file: string;
    type: 'float' | 'double' | 'long' | 'string';
    n: number;
    probes?: Item[];
    ranks_inclusive?: number[];
    ranks_exclusive?: number[];
    quantiles_inclusive?: Item[];
    quantiles_exclusive?: Item[];
    cdf_inclusive?: number[];
    cdf_exclusive?: number[];
    pmf_inclusive?: number[];
    pmf_exclusive?: number[];
  }
  const java = JSON.parse(readFileSync(join(FIXTURES, 'kll_java.json'), 'utf8')) as {
    ranks: number[];
    cases: JavaCase[];
  };
  const longSerDe = new Int64NumberSerDe();
  for (const c of java.cases) {
    it(c.file, () => {
      const bytes = read(c.file);
      const sketch: KllSketchBase<Item> =
        c.type === 'long'
          ? (KllSketch.deserialize(bytes, {
              serde: longSerDe,
              comparator: numberComparator,
            }) as KllSketchBase<Item>)
          : deserialize(c.type, bytes);
      const toNumber = (x: Item): number => Number(x);
      const n = c.n;
      expect(sketch.getK()).toBe(200);
      expect(sketch.isEmpty()).toBe(n === 0);
      expect(sketch.isEstimationMode()).toBe(n > 200);
      expect(sketch.getN()).toBe(n);
      const reserialized =
        c.type === 'long' ? (sketch as KllSketch<number>).serialize(longSerDe) : serialize(sketch);
      expect(reserialized).toEqual(bytes);
      if (n === 0) return;
      expect(toNumber(sketch.getMinItem())).toBe(1);
      expect(toNumber(sketch.getMaxItem())).toBe(n);
      let weight = 0;
      for (const e of sketch) {
        expect(toNumber(e.item)).toBeGreaterThanOrEqual(1);
        expect(toNumber(e.item)).toBeLessThanOrEqual(n);
        weight += e.weight;
      }
      expect(weight).toBe(n);
      // query results computed by Java
      const probes = c.probes!;
      expect(probes.map((p) => sketch.getRank(p))).toEqual(c.ranks_inclusive);
      expect(probes.map((p) => sketch.getRank(p, false))).toEqual(c.ranks_exclusive);
      expect(java.ranks.map((r) => sketch.getQuantile(r))).toEqual(c.quantiles_inclusive);
      expect(java.ranks.map((r) => sketch.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
      expect(sketch.getCDF(probes)).toEqual(c.cdf_inclusive);
      expect(sketch.getCDF(probes, false)).toEqual(c.cdf_exclusive);
      expect(sketch.getPMF(probes)).toEqual(c.pmf_inclusive);
      expect(sketch.getPMF(probes, false)).toEqual(c.pmf_exclusive);
    });
  }
});

describe('KLL fixtures from Python datasketches 5.2.0', () => {
  interface PyCase {
    file: string;
    type: 'float' | 'double' | 'int';
    n: number;
    k: number;
    num_retained: number;
    is_estimation_mode: boolean;
    min: number;
    max: number;
    normalized_rank_error: number;
    items: [number, number][];
    probes?: number[];
    ranks?: number[];
    ranks_inclusive?: number[];
    ranks_exclusive?: number[];
    quantiles_inclusive?: number[];
    quantiles_exclusive?: number[];
    cdf_inclusive?: number[];
    cdf_exclusive?: number[];
    pmf_inclusive?: number[];
    pmf_exclusive?: number[];
  }
  const py = JSON.parse(readFileSync(join(FIXTURES, 'kll_py.json'), 'utf8')) as { cases: PyCase[] };
  for (const c of py.cases) {
    it(c.file, () => {
      const bytes = read(c.file);
      const sketch = deserialize(c.type, bytes);
      expect(serialize(sketch)).toEqual(bytes);
      expect(sketch.getN()).toBe(c.n);
      expect(sketch.getK()).toBe(c.k);
      expect(sketch.getNumRetained()).toBe(c.num_retained);
      expect(sketch.isEstimationMode()).toBe(c.is_estimation_mode);
      expect(sketch.getMinItem()).toBe(c.min);
      expect(sketch.getMaxItem()).toBe(c.max);
      expect(sketch.getNormalizedRankError(false)).toBe(c.normalized_rank_error);
      const entries = [...sketch];
      expect(entries.map((e) => e.item)).toEqual(c.items.map((e) => e[0]));
      expect(entries.reduce((a, e) => a + e.weight, 0)).toBe(c.n);
      if (c.probes) {
        const probes = c.probes;
        expect(probes.map((p) => sketch.getRank(p))).toEqual(c.ranks_inclusive);
        expect(probes.map((p) => sketch.getRank(p, false))).toEqual(c.ranks_exclusive);
        expect(c.ranks!.map((r) => sketch.getQuantile(r))).toEqual(c.quantiles_inclusive);
        expect(c.ranks!.map((r) => sketch.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
        expect(sketch.getCDF(probes)).toEqual(c.cdf_inclusive);
        expect(sketch.getCDF(probes, false)).toEqual(c.cdf_exclusive);
        expect(sketch.getPMF(probes)).toEqual(c.pmf_inclusive);
        expect(sketch.getPMF(probes, false)).toEqual(c.pmf_exclusive);
      }
    });
  }
});
