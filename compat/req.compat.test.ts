/*
 * Cross-language compatibility: REQ sketches serialized here are read by the reference implementation.
 *
 * 1. The official `datasketches` Python package (C++ bindings, compat/python/req_verify.py) deserializes
 *    every sketch and re-serializes it: the bytes must be identical (so the reference holds exactly the same
 *    state), and all query results (ranks, quantiles, CDF, PMF, rank bounds, RSE) are compared exactly.
 *    Python 5.2.0 truncates k to 8 bits, so sketches with k > 255 are only checked by step 2, and its
 *    get_RSE predates a reference fix, so the RSE is only checked by step 2.
 * 2. If a datasketches-cpp checkout is available (cppReferenceDir(): $DATASKETCHES_CPP or
 *    $DATASKETCHES_CPP_DIR) and g++ is installed, compat/cpp/req_verify.cpp is compiled against it and every
 *    discrete state remains exact and floating-point query results allow at most four ULPs.
 * 3. If the datasketches-java jar is available (javaReferenceJar(): $DATASKETCHES_JAVA_JAR),
 *    compat/java/req_verify.java reads the float sketches (Java's ReqSketch holds floats only; there is no
 *    Java REQ sketch of generic items) in both rank accuracy modes. The re-serialized bytes, n, min, max, the
 *    retained items and weights, rank bounds and RSE must be identical. Java answers rank, quantile, CDF and
 *    PMF queries from a sorted view that always includes the exact min and max items (C++ and this port use
 *    the retained items only), so those results are compared with the same kind of view built from the
 *    TypeScript sketch, and with the sketch's own results in exact mode, where both coincide.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ByteWriter } from '../src/common/byte-io';
import { numberComparator, stringComparator } from '../src/common/comparator';
import { QuantilesSortedView } from '../src/common/quantiles-sorted-view';
import { Xoshiro128Random } from '../src/common/random';
import { StringSerDe } from '../src/common/serde';
import { expectNumericTreeWithinUlps } from './float-assertions';
import { ReqFloatsSketch, ReqIntsSketch, ReqSketch, type ReqSketchBase } from '../src/req/index';
import {
  cppReferenceDir,
  javaReferenceJar,
  pythonAvailable,
  runPython,
  tempDir,
  writeSketch,
} from './helpers';

type Item = number | string;
type ItemType = 'float' | 'int' | 'string';

const ROOT = resolve(import.meta.dirname, '..');
const serde = new StringSerDe();
const RANKS = [0, 0.001, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.999, 1];

/** Compiles compat/cpp/<name>.cpp against the reference checkout, or returns undefined if unavailable. */
function cppVerifier(name: string): string | undefined {
  const cppDir = cppReferenceDir();
  if (!cppDir || !existsSync(join(cppDir, 'req', 'include', 'req_sketch.hpp'))) return undefined;
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
  } catch {
    return undefined;
  }
  const out = join(tempDir('ds-req-cpp-'), name);
  execFileSync('g++', [
    '-std=c++17',
    '-O2',
    `-I${join(cppDir, 'common', 'include')}`,
    `-I${join(cppDir, 'req', 'include')}`,
    join(ROOT, 'compat', 'cpp', `${name}.cpp`),
    '-o',
    out,
  ]);
  return out;
}

function input(type: ItemType, i: number): Item {
  const v = ((i * 7919) % 100003) / 7 - 5000;
  if (type === 'float') return Math.fround(v);
  if (type === 'int') return Math.round(v * 3);
  return `s${(i * 7919) % 100003}`;
}

function probesFor(type: ItemType): Item[] {
  if (type === 'string') return ['', 's', 's1', 's2', 's25', 's5', 's50000', 's7', 's99', 'z'];
  if (type === 'int') return [-30000, -15000, -14997, -3000, -1, 0, 1, 3000, 12000, 27855, 30000];
  return [-10000, -5000, -4999, -1000, -0.5, 0, 0.25, 1, 1000, 4000, 9285, 10000].map((x) => Math.fround(x));
}

let seed = 1;
function make(type: ItemType, k: number, hra: boolean): ReqSketchBase<Item> {
  const random = new Xoshiro128Random(seed++);
  if (type === 'float') return new ReqFloatsSketch({ k, hra, random }) as ReqSketchBase<Item>;
  if (type === 'int') return new ReqIntsSketch({ k, hra, random }) as ReqSketchBase<Item>;
  return new ReqSketch<string>({ k, hra, comparator: stringComparator, random }) as ReqSketchBase<Item>;
}

function serialize(sketch: ReqSketchBase<Item>): Uint8Array {
  if (sketch instanceof ReqSketch) return (sketch as ReqSketch<string>).serialize(serde);
  return (sketch as ReqFloatsSketch).serialize();
}

function filled(type: ItemType, k: number, hra: boolean, n: number, from = 0): ReqSketchBase<Item> {
  const s = make(type, k, hra);
  for (let i = from; i < from + n; i++) s.update(input(type, i));
  return s;
}

interface Built {
  name: string;
  type: ItemType;
  sketch: ReqSketchBase<Item>;
  python: boolean;
}

function buildSketches(): Built[] {
  const out: Built[] = [];
  for (const type of ['float', 'int', 'string'] as const) {
    for (const hra of [true, false]) {
      const add = (name: string, sketch: ReqSketchBase<Item>, python = true): void => {
        out.push({ name: `req_${type}_${hra ? 'hra' : 'lra'}_${name}`, type, sketch, python });
      };
      add('empty', make(type, 12, hra));
      add('n1', filled(type, 12, hra, 1));
      add('n4', filled(type, 12, hra, 4));
      add('n5', filled(type, 12, hra, 5));
      add('n60', filled(type, 12, hra, 60));
      const sorted = filled(type, 12, hra, 40);
      sorted.getQuantile(0.5); // sorts level zero
      add('n40_sorted', sorted);
      add('n1000', filled(type, 12, hra, 1000));
      add('k4_n20000', filled(type, 4, hra, 20000));
      add('k30_n200000', filled(type, 30, hra, 200000));
      const merged = filled(type, 20, hra, 3000);
      merged.merge(filled(type, 20, hra, 100, 3000));
      merged.merge(filled(type, 20, hra, 17000, 3100));
      add('k20_merged', merged);
      const deserialized = filled(type, 12, hra, 5000);
      add('k500_n30000', filled(type, 500, hra, 30000), false); // Python 5.2.0 truncates k to 8 bits
      add('n5000', deserialized);
    }
  }
  return out;
}

function queriesFile(dir: string, b: Built): string {
  const w = new ByteWriter();
  const probes = probesFor(b.type);
  w.u32(probes.length);
  if (b.type === 'string') serde.serialize(w, probes as string[]);
  else {
    for (const p of probes as number[]) {
      if (b.type === 'float') w.f32(p);
      else w.i32(p);
    }
  }
  w.u32(RANKS.length);
  for (const r of RANKS) w.f64(r);
  return writeSketch(dir, `${b.name}.queries.bin`, w.toBytes());
}

interface Result {
  n: number;
  k: number;
  hra: boolean;
  num_retained: number;
  is_empty: boolean;
  is_estimation_mode: boolean;
  reserialized?: string;
  rank_lower_bounds: number[][];
  rank_upper_bounds: number[][];
  rse: number[];
  min?: Item;
  max?: Item;
  items?: [Item, number][];
}

function tsQueries(sketch: ReqSketchBase<Item>, type: ItemType): Record<string, unknown> {
  const probes = probesFor(type);
  const r: Record<string, unknown> = {};
  for (const inclusive of [false, true]) {
    const sfx = inclusive ? '_inclusive' : '_exclusive';
    r['ranks' + sfx] = probes.map((p) => sketch.getRank(p, inclusive));
    r['quantiles' + sfx] = RANKS.map((q) => sketch.getQuantile(q, inclusive));
    r['cdf' + sfx] = sketch.getCDF(probes, inclusive);
    r['pmf' + sfx] = sketch.getPMF(probes, inclusive);
  }
  return r;
}

function checkResult(r: Result, b: Built, checkRse = true, allowCppRounding = false): void {
  const s = b.sketch;
  expect(r.n, b.name).toBe(s.getN());
  expect(r.k, b.name).toBe(s.getK());
  expect(r.hra, b.name).toBe(s.isHRA());
  expect(r.num_retained, b.name).toBe(s.getNumRetained());
  expect(r.is_empty, b.name).toBe(s.isEmpty());
  expect(r.is_estimation_mode, b.name).toBe(s.isEstimationMode());
  const compareNumbers = (actual: unknown, expected: unknown, label: string): void => {
    if (allowCppRounding) expectNumericTreeWithinUlps(actual, expected, label);
    else expect(actual, label).toEqual(expected);
  };
  compareNumbers(
    r.rank_lower_bounds,
    [1, 2, 3].map((sd) => RANKS.map((q) => s.getRankLowerBound(q, sd))),
    `${b.name} rank lower bounds`,
  );
  compareNumbers(
    r.rank_upper_bounds,
    [1, 2, 3].map((sd) => RANKS.map((q) => s.getRankUpperBound(q, sd))),
    `${b.name} rank upper bounds`,
  );
  if (checkRse) {
    compareNumbers(
      r.rse,
      RANKS.map((q) => ReqFloatsSketch.getRSE(s.getK(), q, s.isHRA(), s.getN())),
      `${b.name} RSE`,
    );
  }
  if (s.isEmpty()) return;
  expect(r.items, b.name).toEqual([...s].map((e) => [e.item, e.weight]));
  expect(r.min, b.name).toBe(s.getMinItem());
  expect(r.max, b.name).toBe(s.getMaxItem());
  for (const [name, expected] of Object.entries(tsQueries(s, b.type))) {
    compareNumbers(r[name as keyof Result], expected, `${b.name} ${name}`);
  }
}

describe.skipIf(!pythonAvailable())('REQ: TypeScript -> reference (Python datasketches)', () => {
  it('deserializes and re-serializes identically, with identical query results', () => {
    const dir = tempDir('ds-req-');
    const built = buildSketches().filter((b) => b.python);
    const bytes = built.map((b) => serialize(b.sketch));
    const cases = built.map((b, i) => ({
      file: writeSketch(dir, `${b.name}.sk`, bytes[i]!),
      type: b.type,
      probes: probesFor(b.type),
      ranks: RANKS,
    }));
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ cases }));
    const { results } = runPython<{ results: Result[] }>('req_verify.py', [manifest]);
    expect(results.length).toBe(built.length);
    built.forEach((b, i) => {
      const r = results[i]!;
      const expected = Buffer.from(bytes[i]!).toString('hex');
      if (b.sketch.getN() > 0 && b.sketch.getN() <= 4) {
        // Python 5.2.0 sized some raw-item images as if they had a compactor header, leaving 20 zero bytes
        expect([expected, expected + '00'.repeat(20)], b.name).toContain(r.reserialized);
      } else {
        expect(r.reserialized, b.name).toBe(expected);
      }
      // Python 5.2.0's get_RSE returned the lower rank bound; the current reference returns upper bound - rank
      checkResult(r, b, false);
    });
  });
});

const verifier = cppVerifier('req_verify');

describe.skipIf(verifier === undefined)('REQ: TypeScript -> reference (C++ datasketches-cpp)', () => {
  it('gives identical query results', () => {
    const dir = tempDir('ds-req-cpp-');
    for (const b of buildSketches()) {
      const file = writeSketch(dir, `${b.name}.sk`, serialize(b.sketch));
      const out = execFileSync(verifier!, [b.type, file, queriesFile(dir, b)], { encoding: 'utf8' });
      checkResult(JSON.parse(out) as Result, b, true, true);
    }
  });
});

/** A sorted view of the sketch that includes the exact min and max items, as Java builds it. */
function javaStyleView(sketch: ReqSketchBase<number>): QuantilesSortedView<number> {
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

function javaStyleQueries(sketch: ReqSketchBase<number>): Record<string, unknown> {
  const view = javaStyleView(sketch);
  const probes = probesFor('float') as number[];
  const r: Record<string, unknown> = {};
  for (const inclusive of [false, true]) {
    const sfx = inclusive ? '_inclusive' : '_exclusive';
    r['ranks' + sfx] = probes.map((p) => view.getRank(p, inclusive));
    r['quantiles' + sfx] = RANKS.map((q) => view.getQuantile(q, inclusive));
    r['cdf' + sfx] = view.getCDF(probes, inclusive);
    r['pmf' + sfx] = view.getPMF(probes, inclusive);
  }
  return r;
}

const sortedEntries = (entries: [Item, number][]): [Item, number][] =>
  entries.slice().sort((a, b) => a[1] - b[1] || (a[0] as number) - (b[0] as number));

const javaJar = javaReferenceJar();

describe.skipIf(javaJar === undefined)('REQ: TypeScript -> reference (Java datasketches-java)', () => {
  it('gives identical state, bounds and query results', () => {
    const dir = tempDir('ds-req-java-');
    const built = buildSketches().filter((b) => b.type === 'float');
    const bytes = built.map((b) => serialize(b.sketch));
    const lines = built.map(
      (b, i) => `${writeSketch(dir, `${b.name}.sk`, bytes[i]!)} ${queriesFile(dir, b)}`,
    );
    const manifest = join(dir, 'manifest.txt');
    writeFileSync(manifest, lines.join('\n') + '\n');
    const out = execFileSync(
      'java',
      ['-cp', javaJar!, join(ROOT, 'compat', 'java', 'req_verify.java'), manifest],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    const results = JSON.parse(out) as Result[];
    expect(results.length).toBe(built.length);
    built.forEach((b, i) => {
      const r = results[i]!;
      const s = b.sketch as ReqSketchBase<number>;
      // Java writes the unsorted lowest compactor in its own buffer order (and tracks its sorted flag
      // differently), so both images are compared once that compactor is sorted: all compactor headers
      // (state, section size, number of sections) and all items must then be identical
      const fromJava = ReqFloatsSketch.deserialize(new Uint8Array(Buffer.from(r.reserialized!, 'hex')));
      const fromTs = ReqFloatsSketch.deserialize(bytes[i]!);
      fromJava.getSortedView();
      fromTs.getSortedView();
      expect(Buffer.from(fromJava.serialize()).toString('hex'), b.name).toBe(
        Buffer.from(fromTs.serialize()).toString('hex'),
      );
      expect(r.n, b.name).toBe(s.getN());
      expect(r.k, b.name).toBe(s.getK());
      expect(r.hra, b.name).toBe(s.isHRA());
      expect(r.num_retained, b.name).toBe(s.getNumRetained());
      expect(r.is_empty, b.name).toBe(s.isEmpty());
      expect(r.is_estimation_mode, b.name).toBe(s.isEstimationMode());
      expect(r.rank_lower_bounds, b.name).toEqual(
        [1, 2, 3].map((sd) => RANKS.map((q) => s.getRankLowerBound(q, sd))),
      );
      expect(r.rank_upper_bounds, b.name).toEqual(
        [1, 2, 3].map((sd) => RANKS.map((q) => s.getRankUpperBound(q, sd))),
      );
      expect(r.rse, b.name).toEqual(
        RANKS.map((q) => ReqFloatsSketch.getRSE(s.getK(), q, s.isHRA(), s.getN())),
      );
      if (s.isEmpty()) return;
      expect(r.min, b.name).toBe(s.getMinItem());
      expect(r.max, b.name).toBe(s.getMaxItem());
      // Java lists the items of a compactor in its own buffer order
      expect(sortedEntries(r.items!), b.name).toEqual(sortedEntries([...s].map((e) => [e.item, e.weight])));
      expect(r, b.name).toMatchObject(javaStyleQueries(s));
      if (!s.isEstimationMode()) expect(r, b.name).toMatchObject(tsQueries(b.sketch, 'float'));
    });
  });
});
