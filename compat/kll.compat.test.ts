/*
 * Cross-language compatibility: KLL sketches serialized here are read by the reference implementation.
 *
 * 1. The official `datasketches` Python package (C++ bindings, compat/python/kll_verify.py) deserializes
 *    every sketch and re-serializes it: the bytes must be identical (so the reference holds exactly the same
 *    state), and n, k, min, max, retained items and rank error must match. Python 5.2.0 predates the
 *    reference change that includes the exact min and max in the sorted view, so its query results are
 *    compared in exact mode only (where both semantics coincide).
 * 2. If a datasketches-cpp checkout is available (cppReferenceDir(): $DATASKETCHES_CPP or
 *    $DATASKETCHES_CPP_DIR) and g++ is installed, compat/cpp/kll_verify.cpp is compiled against it and every
 *    query result must be identical (===).
 * 3. If the datasketches-java jar is available (javaReferenceJar(): $DATASKETCHES_JAVA_JAR),
 *    compat/java/kll_verify.java reads the float, double and string sketches (Java has no KLL sketch of
 *    int32) with KllFloatsSketch / KllDoublesSketch / KllItemsSketch<String>: the re-serialized bytes, the
 *    retained items and weights, and every query result must be identical (===).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ByteWriter } from '../src/common/byte-io';
import { stringComparator } from '../src/common/comparator';
import { Xoshiro128Random } from '../src/common/random';
import { StringSerDe } from '../src/common/serde';
import {
  KllDoublesSketch,
  KllFloatsSketch,
  KllIntsSketch,
  KllSketch,
  type KllSketchBase,
} from '../src/kll/index';
import {
  cppReferenceDir,
  javaReferenceJar,
  pythonAvailable,
  runPython,
  tempDir,
  writeSketch,
} from './helpers';

type Item = number | string;
type ItemType = 'float' | 'double' | 'int' | 'string';

const ROOT = resolve(import.meta.dirname, '..');
const serde = new StringSerDe();
const RANKS = [0, 0.001, 0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99, 0.999, 1];

/** Compiles compat/cpp/<name>.cpp against the reference checkout, or returns undefined if unavailable. */
function cppVerifier(name: string): string | undefined {
  const cppDir = cppReferenceDir();
  if (!cppDir || !existsSync(join(cppDir, 'kll', 'include', 'kll_sketch.hpp'))) return undefined;
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
  } catch {
    return undefined;
  }
  const out = join(tempDir('ds-kll-cpp-'), name);
  execFileSync('g++', [
    '-std=c++17',
    '-O2',
    `-I${join(cppDir, 'common', 'include')}`,
    `-I${join(cppDir, 'kll', 'include')}`,
    join(ROOT, 'compat', 'cpp', `${name}.cpp`),
    '-o',
    out,
  ]);
  return out;
}

function input(type: ItemType, i: number): Item {
  const v = ((i * 7919) % 100003) / 7 - 5000;
  switch (type) {
    case 'float':
      return Math.fround(v);
    case 'double':
      return v;
    case 'int':
      return Math.round(v * 3);
    case 'string':
      return `s${(i * 7919) % 100003}`;
  }
}

function probesFor(type: ItemType): Item[] {
  if (type === 'string') return ['', 's', 's1', 's2', 's25', 's5', 's50000', 's7', 's99', 'z'];
  if (type === 'int') return [-30000, -15000, -14997, -3000, -1, 0, 1, 3000, 12000, 27855, 30000];
  const p = [-10000, -5000, -4999, -1000, -0.5, 0, 0.25, 1, 1000, 4000, 9285, 10000];
  return type === 'float' ? p.map((x) => Math.fround(x)) : p;
}

let seed = 1;
function make(type: ItemType, k: number): KllSketchBase<Item> {
  const random = new Xoshiro128Random(seed++);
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

function serialize(sketch: KllSketchBase<Item>): Uint8Array {
  if (sketch instanceof KllSketch) return (sketch as KllSketch<string>).serialize(serde);
  return (sketch as KllDoublesSketch).serialize();
}

function filled(type: ItemType, k: number, n: number, from = 0): KllSketchBase<Item> {
  const s = make(type, k);
  for (let i = from; i < from + n; i++) s.update(input(type, i));
  return s;
}

interface Built {
  name: string;
  type: ItemType;
  sketch: KllSketchBase<Item>;
}

function buildSketches(): Built[] {
  const out: Built[] = [];
  for (const type of ['float', 'double', 'int', 'string'] as const) {
    const add = (name: string, sketch: KllSketchBase<Item>): void => {
      out.push({ name: `kll_${type}_${name}`, type, sketch });
    };
    add('empty', make(type, 200));
    add('n1', filled(type, 200, 1));
    add('n3', filled(type, 200, 3));
    add('n150', filled(type, 200, 150));
    add('k1000_n900', filled(type, 1000, 900)); // buffer still growing to k
    const sorted = filled(type, 200, 120);
    sorted.getQuantile(0.5); // sorts level zero
    add('n120_sorted', sorted);
    add('n10000', filled(type, 200, 10000));
    add('k8_n3000', filled(type, 8, 3000));
    add('k4000_n100000', filled(type, 4000, 100000));
    const merged = filled(type, 256, 20000);
    merged.merge(filled(type, 96, 10000, 20000));
    add('k256_merged_k96', merged);
    const multi = make(type, 8);
    for (let s = 0; s < 4; s++) multi.merge(filled(type, 8, 100 + 37 * s, 1000 * s));
    add('k8_multi_merge', multi);
    const weighted = make(type, 200);
    for (let i = 0; i < 3000; i++) weighted.update(input(type, i), 1 + (i % 13) * 100);
    weighted.update(input(type, 99999), 2 ** 40 + 3);
    add('weighted', weighted);
    const exactWeighted = make(type, 200);
    for (let i = 0; i < 20; i++) exactWeighted.update(input(type, i), 1 + (i % 5));
    add('weighted_exact', exactWeighted);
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
      else if (b.type === 'int') w.i32(p);
      else w.f64(p);
    }
  }
  w.u32(RANKS.length);
  for (const r of RANKS) w.f64(r);
  return writeSketch(dir, `${b.name}.queries.bin`, w.toBytes());
}

interface Result {
  file?: string;
  n: number;
  k: number;
  num_retained: number;
  is_empty: boolean;
  is_estimation_mode: boolean;
  normalized_rank_error: number;
  normalized_rank_error_pmf: number;
  reserialized?: string;
  min?: Item;
  max?: Item;
  items?: [Item, number][];
  ranks_inclusive?: number[];
  ranks_exclusive?: number[];
  quantiles_inclusive?: Item[];
  quantiles_exclusive?: Item[];
  cdf_inclusive?: number[];
  cdf_exclusive?: number[];
  pmf_inclusive?: number[];
  pmf_exclusive?: number[];
}

function tsQueries(sketch: KllSketchBase<Item>, type: ItemType): Partial<Result> {
  const probes = probesFor(type);
  const r: Partial<Result> = {};
  for (const inclusive of [false, true]) {
    const sfx = inclusive ? '_inclusive' : '_exclusive';
    (r as Record<string, unknown>)['ranks' + sfx] = probes.map((p) => sketch.getRank(p, inclusive));
    (r as Record<string, unknown>)['quantiles' + sfx] = RANKS.map((q) => sketch.getQuantile(q, inclusive));
    (r as Record<string, unknown>)['cdf' + sfx] = sketch.getCDF(probes, inclusive);
    (r as Record<string, unknown>)['pmf' + sfx] = sketch.getPMF(probes, inclusive);
  }
  return r;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

describe.skipIf(!pythonAvailable())('KLL: TypeScript -> reference (Python datasketches)', () => {
  it('deserializes and re-serializes identically, with identical state', () => {
    const dir = tempDir('ds-kll-');
    const built = buildSketches();
    const cases = built.map((b) => ({
      file: writeSketch(dir, `${b.name}.sk`, serialize(b.sketch)),
      type: b.type,
      probes: probesFor(b.type),
      ranks: RANKS,
    }));
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ cases }));
    const { results } = runPython<{ results: Result[] }>('kll_verify.py', [manifest]);
    expect(results.length).toBe(built.length);
    built.forEach((b, i) => {
      const r = results[i]!;
      const s = b.sketch;
      const bytes = serialize(s);
      expect(r.reserialized, b.name).toBe(hex(bytes));
      expect(r.n, b.name).toBe(s.getN());
      expect(r.k, b.name).toBe(s.getK());
      expect(r.num_retained, b.name).toBe(s.getNumRetained());
      expect(r.is_empty, b.name).toBe(s.isEmpty());
      expect(r.is_estimation_mode, b.name).toBe(s.isEstimationMode());
      expect(r.normalized_rank_error, b.name).toBe(s.getNormalizedRankError(false));
      expect(r.normalized_rank_error_pmf, b.name).toBe(s.getNormalizedRankError(true));
      if (s.isEmpty()) return;
      expect(r.min, b.name).toBe(s.getMinItem());
      expect(r.max, b.name).toBe(s.getMaxItem());
      // the same items with the same weights (5.2.0's iterator misreports weights when level zero is empty)
      const entries = [...s];
      expect(
        r.items!.map((e) => e[0]),
        b.name,
      ).toEqual(entries.map((e) => e.item));
      if (entries[0]!.weight === 1) {
        expect(
          r.items!.map((e) => e[1]),
          b.name,
        ).toEqual(entries.map((e) => e.weight));
      }
      if (!s.isEstimationMode()) expect(r, b.name).toMatchObject(tsQueries(s, b.type));
    });
  });
});

const verifier = cppVerifier('kll_verify');

describe.skipIf(verifier === undefined)('KLL: TypeScript -> reference (C++ datasketches-cpp)', () => {
  it('gives identical query results', () => {
    const dir = tempDir('ds-kll-cpp-');
    for (const b of buildSketches()) {
      const file = writeSketch(dir, `${b.name}.sk`, serialize(b.sketch));
      const queries = queriesFile(dir, b);
      const out = execFileSync(verifier!, [b.type, file, queries], { encoding: 'utf8' });
      const r = JSON.parse(out) as Result;
      const s = b.sketch;
      expect(r.n, b.name).toBe(s.getN());
      expect(r.num_retained, b.name).toBe(s.getNumRetained());
      expect(r.is_estimation_mode, b.name).toBe(s.isEstimationMode());
      expect(r.normalized_rank_error, b.name).toBe(s.getNormalizedRankError(false));
      if (s.isEmpty()) continue;
      expect(r.min, b.name).toBe(s.getMinItem());
      expect(r.max, b.name).toBe(s.getMaxItem());
      expect(r.items, b.name).toEqual([...s].map((e) => [e.item, e.weight]));
      expect(r, b.name).toMatchObject(tsQueries(s, b.type));
    }
  });
});

const javaJar = javaReferenceJar();

describe.skipIf(javaJar === undefined)('KLL: TypeScript -> reference (Java datasketches-java)', () => {
  it('gives identical state and query results', () => {
    const dir = tempDir('ds-kll-java-');
    const built = buildSketches().filter((b) => b.type !== 'int');
    const bytes = built.map((b) => serialize(b.sketch));
    const lines = built.map(
      (b, i) => `${b.type} ${writeSketch(dir, `${b.name}.sk`, bytes[i]!)} ${queriesFile(dir, b)}`,
    );
    const manifest = join(dir, 'manifest.txt');
    writeFileSync(manifest, lines.join('\n') + '\n');
    const out = execFileSync(
      'java',
      ['-cp', javaJar!, join(ROOT, 'compat', 'java', 'kll_verify.java'), manifest],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
    const results = JSON.parse(out) as Result[];
    expect(results.length).toBe(built.length);
    built.forEach((b, i) => {
      const r = results[i]!;
      const s = b.sketch;
      expect(r.reserialized, b.name).toBe(hex(bytes[i]!));
      expect(r.n, b.name).toBe(s.getN());
      expect(r.k, b.name).toBe(s.getK());
      expect(r.num_retained, b.name).toBe(s.getNumRetained());
      expect(r.is_empty, b.name).toBe(s.isEmpty());
      expect(r.is_estimation_mode, b.name).toBe(s.isEstimationMode());
      expect(r.normalized_rank_error, b.name).toBe(s.getNormalizedRankError(false));
      expect(r.normalized_rank_error_pmf, b.name).toBe(s.getNormalizedRankError(true));
      if (s.isEmpty()) return;
      expect(r.items, b.name).toEqual([...s].map((e) => [e.item, e.weight]));
      expect(r.min, b.name).toBe(s.getMinItem());
      expect(r.max, b.name).toBe(s.getMaxItem());
      expect(r, b.name).toMatchObject(tsQueries(s, b.type));
    });
  });
});
