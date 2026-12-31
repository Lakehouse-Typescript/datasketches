/*
 * Fixture tests: sketches serialized by the reference C++ implementation (compat/cpp/req_fixtures.cpp)
 * and by Java deserialize here with identical query results, and exact-mode sketches built here from
 * the same input serialize to identical bytes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { numberComparator, stringComparator } from '../../src/common/comparator';
import { QuantilesSortedView } from '../../src/common/quantiles-sorted-view';
import { Xoshiro128Random } from '../../src/common/random';
import { StringSerDe } from '../../src/common/serde';
import { ReqFloatsSketch, ReqIntsSketch, ReqSketch, type ReqSketchBase } from '../../src/req/index';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'req');

type Item = number | string;
type ItemType = 'float' | 'int' | 'string';

interface Case {
  file: string;
  sorted_file?: string;
  type: ItemType;
  mode: 'exact' | 'estimation';
  input?: { k: number; hra: boolean; n: number; n2: number };
  serialized_size: number;
  n: number;
  k: number;
  hra: boolean;
  num_retained: number;
  is_empty: boolean;
  is_estimation_mode: boolean;
  quantile_ranks: number[];
  rank_lower_bounds_1?: number[];
  rank_lower_bounds_2?: number[];
  rank_lower_bounds_3?: number[];
  rank_upper_bounds_1?: number[];
  rank_upper_bounds_2?: number[];
  rank_upper_bounds_3?: number[];
  rse?: number[];
  min?: Item;
  max?: Item;
  probes?: Item[];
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

// deterministic inputs, mirrored from compat/cpp/req_fixtures.cpp
function inputFloat(i: number): number {
  return Math.fround(((i * 7919) % 10007) / 3 - 1000);
}
function inputInt(i: number): number {
  return ((i * 7919) % 10007) - 5000;
}
function inputString(i: number): string {
  return (i % 3 === 0 ? 'ké' : 'k') + String((i * 7919) % 10007);
}

const serde = new StringSerDe();

function newSketch(type: ItemType, k: number, hra: boolean): ReqSketchBase<Item> {
  const random = new Xoshiro128Random(7);
  switch (type) {
    case 'float':
      return new ReqFloatsSketch({ k, hra, random }) as ReqSketchBase<Item>;
    case 'int':
      return new ReqIntsSketch({ k, hra, random }) as ReqSketchBase<Item>;
    case 'string':
      return new ReqSketch<string>({ k, hra, comparator: stringComparator, random }) as ReqSketchBase<Item>;
  }
}

function input(type: ItemType, i: number): Item {
  return type === 'float' ? inputFloat(i) : type === 'int' ? inputInt(i) : inputString(i);
}

function serialize(sketch: ReqSketchBase<Item>): Uint8Array {
  if (sketch instanceof ReqSketch) return (sketch as ReqSketch<string>).serialize(serde);
  return (sketch as ReqFloatsSketch).serialize();
}

function serializedSize(sketch: ReqSketchBase<Item>): number {
  if (sketch instanceof ReqSketch) return (sketch as ReqSketch<string>).getSerializedSizeBytes(serde);
  return (sketch as ReqFloatsSketch).getSerializedSizeBytes();
}

function deserialize(type: ItemType, bytes: Uint8Array): ReqSketchBase<Item> {
  switch (type) {
    case 'float':
      return ReqFloatsSketch.deserialize(bytes) as ReqSketchBase<Item>;
    case 'int':
      return ReqIntsSketch.deserialize(bytes) as ReqSketchBase<Item>;
    case 'string':
      return ReqSketch.deserialize(bytes, { serde, comparator: stringComparator }) as ReqSketchBase<Item>;
  }
}

function read(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

function checkBounds(sketch: ReqSketchBase<Item>, c: Case): void {
  for (const sd of [1, 2, 3] as const) {
    const lb = c[`rank_lower_bounds_${sd}`];
    const ub = c[`rank_upper_bounds_${sd}`];
    if (lb) expect(c.quantile_ranks.map((r) => sketch.getRankLowerBound(r, sd))).toEqual(lb);
    if (ub) expect(c.quantile_ranks.map((r) => sketch.getRankUpperBound(r, sd))).toEqual(ub);
  }
  if (c.rse) {
    expect(c.quantile_ranks.map((r) => ReqFloatsSketch.getRSE(c.k, r, c.hra, c.n))).toEqual(c.rse);
  }
}

function checkQueries(sketch: ReqSketchBase<Item>, c: Case): void {
  expect(sketch.getN()).toBe(c.n);
  expect(sketch.getK()).toBe(c.k);
  expect(sketch.isHRA()).toBe(c.hra);
  expect(sketch.getNumRetained()).toBe(c.num_retained);
  expect(sketch.isEmpty()).toBe(c.is_empty);
  expect(sketch.isEstimationMode()).toBe(c.is_estimation_mode);
  checkBounds(sketch, c);
  if (c.is_empty) {
    expect(() => sketch.getMinItem()).toThrow(Error);
    expect(() => sketch.getRank(input(c.type, 0))).toThrow(Error);
    return;
  }
  expect(sketch.getMinItem()).toBe(c.min);
  expect(sketch.getMaxItem()).toBe(c.max);
  const probes = c.probes!;
  expect(probes.map((p) => sketch.getRank(p))).toEqual(c.ranks_inclusive);
  expect(probes.map((p) => sketch.getRank(p, false))).toEqual(c.ranks_exclusive);
  expect(sketch.getRanks(probes)).toEqual(c.ranks_inclusive);
  expect(sketch.getRanks(probes, false)).toEqual(c.ranks_exclusive);
  expect(c.quantile_ranks.map((r) => sketch.getQuantile(r))).toEqual(c.quantiles_inclusive);
  expect(c.quantile_ranks.map((r) => sketch.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
  expect(sketch.getQuantiles(c.quantile_ranks, false)).toEqual(c.quantiles_exclusive);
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

function load(name: string): Case[] {
  return (JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as { cases: Case[] }).cases;
}

const exactCases = load('req_cpp_exact.json');
const estimationCases = load('req_cpp_estimation.json');

describe('REQ fixtures from C++ (deserialize and query)', () => {
  for (const c of [...exactCases, ...estimationCases]) {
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

describe('REQ fixtures from C++ (rebuild exact mode byte-identically)', () => {
  for (const c of exactCases) {
    it(c.file, () => {
      const { k, hra, n, n2 } = c.input!;
      const sketch = newSketch(c.type, k, hra);
      for (let i = 0; i < n; i++) sketch.update(input(c.type, i));
      if (n2 > 0) {
        const other = newSketch(c.type, k, hra);
        for (let i = n; i < n + n2; i++) other.update(input(c.type, i));
        sketch.merge(other);
      }
      expect(serialize(sketch)).toEqual(read(c.file));
      expect(serializedSize(sketch)).toBe(c.serialized_size);
      checkQueries(sketch, c); // sorts level zero like the reference
      expect(serialize(sketch)).toEqual(read(c.sorted_file!));
    });
  }
});

interface JavaCase {
  file: string;
  n: number;
  min: number;
  max: number;
  probes?: number[];
  ranks_inclusive?: number[];
  ranks_exclusive?: number[];
  quantiles_inclusive?: number[];
  quantiles_exclusive?: number[];
  cdf_inclusive?: number[];
  cdf_exclusive?: number[];
  pmf_inclusive?: number[];
  pmf_exclusive?: number[];
  rank_lower_bounds_1?: number[];
  rank_lower_bounds_2?: number[];
  rank_lower_bounds_3?: number[];
  rank_upper_bounds_1?: number[];
  rank_upper_bounds_2?: number[];
  rank_upper_bounds_3?: number[];
  rse?: number[];
}

/** A sorted view of the sketch that includes the exact min and max items, as Java builds it. */
function javaStyleView(sketch: ReqFloatsSketch): QuantilesSortedView<number> {
  const runs: { items: number[]; weight: number }[] = [];
  for (const { item, weight } of sketch) {
    const last = runs[runs.length - 1];
    if (last && last.weight === weight) last.items.push(item);
    else runs.push({ items: [item], weight });
  }
  const view = new QuantilesSortedView<number>(numberComparator, true);
  const min = sketch.getMinItem();
  if (!runs.some((r) => r.items.includes(min))) view.addMin(min);
  for (const r of runs)
    view.add(
      r.items.sort((a, b) => a - b),
      0,
      r.items.length,
      r.weight,
    );
  view.convertToCumulativeWithMax(sketch.getMaxItem());
  return view;
}

describe('REQ fixtures from Java', () => {
  const java = JSON.parse(readFileSync(join(FIXTURES, 'req_java.json'), 'utf8')) as {
    ranks: number[];
    cases: JavaCase[];
  };
  for (const c of java.cases) {
    it(c.file, () => {
      const bytes = read(c.file);
      const sketch = ReqFloatsSketch.deserialize(bytes);
      expect(sketch.isHRA()).toBe(true);
      expect(sketch.getK()).toBe(12);
      expect(sketch.isEmpty()).toBe(c.n === 0);
      expect(sketch.getN()).toBe(c.n);
      expect(sketch.serialize()).toEqual(bytes);
      if (c.n === 0) return;
      expect(sketch.isEstimationMode()).toBe(c.n > 10 && c.file.startsWith('req_float_n'));
      expect(sketch.getMinItem()).toBe(c.min);
      expect(sketch.getMaxItem()).toBe(c.max);
      let weight = 0;
      for (const e of sketch) {
        expect(e.item).toBeGreaterThanOrEqual(c.min);
        expect(e.item).toBeLessThanOrEqual(c.max);
        weight += e.weight;
      }
      expect(weight).toBe(c.n);
      // Java answers REQ queries from a sorted view that always includes the exact min and max items;
      // C++ (and this port) uses the retained items only. Both agree on the retained items and weights,
      // so a view built like Java's from this sketch must reproduce Java's numbers exactly.
      const view = javaStyleView(sketch);
      const probes = c.probes!;
      expect(probes.map((p) => view.getRank(p))).toEqual(c.ranks_inclusive);
      expect(probes.map((p) => view.getRank(p, false))).toEqual(c.ranks_exclusive);
      expect(java.ranks.map((r) => view.getQuantile(r))).toEqual(c.quantiles_inclusive);
      expect(java.ranks.map((r) => view.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
      expect(view.getCDF(probes)).toEqual(c.cdf_inclusive);
      expect(view.getCDF(probes, false)).toEqual(c.cdf_exclusive);
      expect(view.getPMF(probes)).toEqual(c.pmf_inclusive);
      expect(view.getPMF(probes, false)).toEqual(c.pmf_exclusive);
      if (!sketch.isEstimationMode()) {
        // without compaction min and max are retained, and the semantics coincide
        expect(probes.map((p) => sketch.getRank(p))).toEqual(c.ranks_inclusive);
        expect(java.ranks.map((r) => sketch.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
        expect(sketch.getPMF(probes)).toEqual(c.pmf_inclusive);
      }
      for (const sd of [1, 2, 3] as const) {
        expect(java.ranks.map((r) => sketch.getRankLowerBound(r, sd))).toEqual(c[`rank_lower_bounds_${sd}`]);
        expect(java.ranks.map((r) => sketch.getRankUpperBound(r, sd))).toEqual(c[`rank_upper_bounds_${sd}`]);
      }
      expect(java.ranks.map((r) => ReqFloatsSketch.getRSE(12, r, true, c.n))).toEqual(c.rse);
    });
  }
});

describe('REQ fixtures from Python datasketches 5.2.0', () => {
  interface PyCase {
    file: string;
    type: 'float' | 'int';
    n: number;
    k: number;
    hra: boolean;
    num_retained: number;
    is_estimation_mode: boolean;
    min: number;
    max: number;
    probes: number[];
    ranks: number[];
    rank_lower_bounds: number[][];
    rank_upper_bounds: number[][];
    ranks_inclusive: number[];
    ranks_exclusive: number[];
    quantiles_inclusive: number[];
    quantiles_exclusive: number[];
    cdf_inclusive: number[];
    cdf_exclusive: number[];
    pmf_inclusive: number[];
    pmf_exclusive: number[];
  }
  const py = JSON.parse(readFileSync(join(FIXTURES, 'req_py.json'), 'utf8')) as { cases: PyCase[] };
  for (const c of py.cases) {
    it(c.file, () => {
      const bytes = read(c.file);
      const sketch = deserialize(c.type, bytes);
      const out = serialize(sketch);
      // 5.2.0 left 20 zero bytes after some raw-item images; they are ignored when reading
      if (c.n <= 4 && bytes.length === out.length + 20) {
        expect(bytes.subarray(0, out.length)).toEqual(out);
        expect(bytes.subarray(out.length).every((b) => b === 0)).toBe(true);
      } else {
        expect(out).toEqual(bytes);
      }
      expect(sketch.getN()).toBe(c.n);
      expect(sketch.getK()).toBe(c.k);
      expect(sketch.isHRA()).toBe(c.hra);
      expect(sketch.getNumRetained()).toBe(c.num_retained);
      expect(sketch.isEstimationMode()).toBe(c.is_estimation_mode);
      expect(sketch.getMinItem()).toBe(c.min);
      expect(sketch.getMaxItem()).toBe(c.max);
      expect([1, 2, 3].map((sd) => c.ranks.map((r) => sketch.getRankLowerBound(r, sd)))).toEqual(
        c.rank_lower_bounds,
      );
      expect([1, 2, 3].map((sd) => c.ranks.map((r) => sketch.getRankUpperBound(r, sd)))).toEqual(
        c.rank_upper_bounds,
      );
      const probes = c.probes;
      expect(probes.map((p) => sketch.getRank(p))).toEqual(c.ranks_inclusive);
      expect(probes.map((p) => sketch.getRank(p, false))).toEqual(c.ranks_exclusive);
      expect(c.ranks.map((r) => sketch.getQuantile(r))).toEqual(c.quantiles_inclusive);
      expect(c.ranks.map((r) => sketch.getQuantile(r, false))).toEqual(c.quantiles_exclusive);
      expect(sketch.getCDF(probes)).toEqual(c.cdf_inclusive);
      expect(sketch.getCDF(probes, false)).toEqual(c.cdf_exclusive);
      expect(sketch.getPMF(probes)).toEqual(c.pmf_inclusive);
      expect(sketch.getPMF(probes, false)).toEqual(c.pmf_exclusive);
    });
  }
});
