/*
 * Cross-language compatibility of the classic Quantiles sketch: sketches built and serialized
 * here are read by the reference implementation, which must return exactly (===) the same query
 * results; exact-mode sketches the reference builds from the same input must serialize to the
 * same bytes.
 *
 * - Python 5.2 queries only retained samples, omitting endpoints lost in compaction.
 * - optionally, the C++ library itself: with DATASKETCHES_CPP pointing to a datasketches-cpp
 *   checkout, compat/cpp/quantiles_ref.cpp is compiled and run on the same files.
 * - optionally, datasketches-java: with DATASKETCHES_JAVA_JAR set, compat/java/quantiles_reference.java
 *   reads the doubles and strings sketches; its results are compared with an emulation of Java's
 *   (documented) query semantics, see test/quantiles/java-semantics.ts.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stringComparator } from '../src/common/comparator';
import { Xoshiro128Random } from '../src/common/random';
import { StringSerDe } from '../src/common/serde';
import {
  QuantilesDoublesSketch,
  QuantilesFloatsSketch,
  QuantilesIntsSketch,
  QuantilesSketch,
  type AnyQuantilesSketch,
} from '../src/quantiles/index';
import { legacyViewIfNeeded } from '../test/common/legacy-view';
import { checkAgainstJava, type JavaDump } from '../test/quantiles/java-semantics';
import { javaReferenceJar, pythonAvailable, runPython, tempDir, writeSketch } from './helpers';
import { compileCppReference } from './quantiles-cpp';

type Item = number | string;
type ItemType = 'double' | 'float' | 'int' | 'string';

interface Case {
  name: string;
  type: ItemType;
  k: number;
  sketch: AnyQuantilesSketch<Item>;
  inputs: Item[] | null;
}

const serde = new StringSerDe();
const rnd = new Xoshiro128Random(20261125);

function serialize(sk: AnyQuantilesSketch<Item>): Uint8Array {
  return sk instanceof QuantilesSketch
    ? (sk as QuantilesSketch<string>).serialize(serde)
    : (sk as QuantilesDoublesSketch).serialize();
}

function deserialize(type: ItemType, bytes: Uint8Array): AnyQuantilesSketch<Item> {
  const random = new Xoshiro128Random(3);
  if (type === 'string') {
    return QuantilesSketch.deserialize(bytes, {
      serde,
      comparator: stringComparator,
      random,
    }) as AnyQuantilesSketch<Item>;
  }
  const cls =
    type === 'double'
      ? QuantilesDoublesSketch
      : type === 'float'
        ? QuantilesFloatsSketch
        : QuantilesIntsSketch;
  return cls.deserialize(bytes, { random }) as AnyQuantilesSketch<Item>;
}

function newSketch(type: ItemType, k: number): AnyQuantilesSketch<Item> {
  const random = new Xoshiro128Random(Math.floor(rnd.nextDouble() * 1e9));
  if (type === 'string') {
    return new QuantilesSketch<string>({
      k,
      comparator: stringComparator,
      random,
    }) as AnyQuantilesSketch<Item>;
  }
  const cls =
    type === 'double'
      ? QuantilesDoublesSketch
      : type === 'float'
        ? QuantilesFloatsSketch
        : QuantilesIntsSketch;
  return new cls({ k, random }) as AnyQuantilesSketch<Item>;
}

function value(type: ItemType, i: number): Item {
  const u = rnd.nextDouble();
  switch (type) {
    case 'double':
      return u * 2000 - 1000;
    case 'float':
      return Math.fround(Math.exp(u * 8));
    case 'int':
      return Math.floor(u * 200000) - 100000;
    case 'string':
      return String(Math.floor(u * 100000) + i * 0);
  }
}

function build(name: string, type: ItemType, k: number, n: number, keepInputs: boolean): Case {
  const sk = newSketch(type, k);
  const inputs: Item[] = [];
  for (let i = 0; i < n; i++) {
    const v = value(type, i);
    inputs.push(v);
    (sk as QuantilesSketch<Item>).update(v);
  }
  return { name, type, k, sketch: sk, inputs: keepInputs ? inputs : null };
}

function merged(name: string, type: ItemType, ks: number[], n: number): Case {
  const target = newSketch(type, ks[0]!);
  for (let p = 1; p < ks.length; p++) {
    const part = build('', type, ks[p]!, n, false).sketch;
    (target as QuantilesDoublesSketch).merge(part as QuantilesDoublesSketch);
  }
  return { name, type, k: target.getK(), sketch: target, inputs: null };
}

function cases(): Case[] {
  return [
    build('double_exact', 'double', 128, 200, true),
    build('double_empty', 'double', 2, 0, true),
    build('double_k2', 'double', 2, 1000, false),
    build('double_est', 'double', 128, 100000, false),
    build('float_exact', 'float', 256, 300, true),
    build('float_est', 'float', 64, 20000, false),
    build('int_exact', 'int', 32, 50, true),
    build('int_est', 'int', 32, 10000, false),
    build('string_exact', 'string', 64, 100, true),
    build('string_est', 'string', 64, 3000, false),
    build('string_empty', 'string', 16, 0, true),
    merged('double_standard_merge', 'double', [16, 16, 16, 16, 16, 16], 1000),
    merged('double_downsampling_merge', 'double', [256, 128, 64, 256, 32], 3000),
    merged('float_merge', 'float', [64, 32, 64], 5000),
    merged('int_merge_exact_into', 'int', [128, 32], 500),
    merged('string_merge', 'string', [32, 64, 16], 2000),
  ];
}

/** Query points chosen from the sketch itself. */
function points(sk: AnyQuantilesSketch<Item>, type: ItemType) {
  if (sk.isEmpty()) return { rankPoints: [], fractions: [], splitPoints: [] };
  const items = sk.getSortedView().getItems();
  const step = Math.max(1, Math.floor(items.length / 50));
  const rankPoints: Item[] = [];
  for (let i = 0; i < items.length; i += step) rankPoints.push(items[i]!);
  if (type === 'string') rankPoints.push('', '~');
  else if (type === 'int') rankPoints.push((sk.getMinItem() as number) - 1, (sk.getMaxItem() as number) + 1);
  else
    rankPoints.push(
      Math.fround((sk.getMinItem() as number) - 1),
      Math.fround((sk.getMaxItem() as number) + 1),
    );
  const fractions: number[] = [];
  for (let i = 0; i <= 100; i++) fractions.push(i / 100);
  const splitPoints: Item[] = [];
  for (let i = step >> 1; i < items.length; i += Math.max(1, Math.floor(items.length / 9))) {
    const x = items[i]!;
    if (splitPoints.length === 0 || splitPoints[splitPoints.length - 1]! < x) splitPoints.push(x);
  }
  return { rankPoints, fractions, splitPoints };
}

interface PyResult {
  n: number;
  k: number;
  numRetained: number;
  isEmpty: boolean;
  isEstimationMode: boolean;
  nreFalse: number;
  nreTrue: number;
  min?: Item;
  max?: Item;
  ranksIncl?: number[];
  ranksExcl?: number[];
  quantilesIncl?: Item[];
  quantilesExcl?: Item[];
  cdfIncl?: number[];
  cdfExcl?: number[];
  pmfIncl?: number[];
  pmfExcl?: number[];
  reserialized: string;
  built?: string;
}

describe.skipIf(!pythonAvailable())('classic Quantiles: TypeScript -> reference (Python bindings)', () => {
  it('the reference reads TypeScript sketches and returns identical query results', () => {
    const dir = tempDir('ds-quantiles-');
    const all = cases();
    const manifest = all.map((c) => {
      const bytes = serialize(c.sketch);
      const file = writeSketch(dir, `${c.name}.sk`, bytes);
      return { file, type: c.type, k: c.k, inputs: c.inputs, ...points(c.sketch, c.type), bytes };
    });
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest.map(({ bytes: _b, ...m }) => m)));
    const results = runPython<PyResult[]>('quantiles_verify.py', [manifestPath]);
    expect(results.length).toBe(all.length);
    for (let i = 0; i < all.length; i++) {
      const c = all[i]!;
      const m = manifest[i]!;
      const r = results[i]!;
      const sk = c.sketch;
      const ctx = c.name;
      expect(r.n, ctx).toBe(sk.getN());
      expect(r.k, ctx).toBe(sk.getK());
      expect(r.numRetained, ctx).toBe(sk.getNumRetained());
      expect(r.isEmpty, ctx).toBe(sk.isEmpty());
      expect(r.isEstimationMode, ctx).toBe(sk.isEstimationMode());
      expect(r.nreFalse, ctx).toBe(sk.getNormalizedRankError(false));
      expect(r.nreTrue, ctx).toBe(sk.getNormalizedRankError(true));
      expect(r.reserialized, ctx).toBe(Buffer.from(m.bytes).toString('hex'));
      if (c.inputs !== null) expect(r.built, ctx).toBe(Buffer.from(m.bytes).toString('hex'));
      if (sk.isEmpty()) continue;
      expect(r.min, ctx).toBe(sk.getMinItem());
      expect(r.max, ctx).toBe(sk.getMaxItem());
      const queries = legacyViewIfNeeded(sk) ?? sk;
      expect(r.ranksIncl, ctx).toEqual(m.rankPoints.map((x) => queries.getRank(x, true)));
      expect(r.ranksExcl, ctx).toEqual(m.rankPoints.map((x) => queries.getRank(x, false)));
      expect(r.quantilesIncl, ctx).toEqual(queries.getQuantiles(m.fractions, true));
      expect(r.quantilesExcl, ctx).toEqual(queries.getQuantiles(m.fractions, false));
      expect(r.cdfIncl, ctx).toEqual(queries.getCDF(m.splitPoints, true));
      expect(r.cdfExcl, ctx).toEqual(queries.getCDF(m.splitPoints, false));
      expect(r.pmfIncl, ctx).toEqual(queries.getPMF(m.splitPoints, true));
      expect(r.pmfExcl, ctx).toEqual(queries.getPMF(m.splitPoints, false));
    }
  });
});

/* ------------------------------ optional: the C++ library itself ------------------------------ */

const cppTool = compileCppReference('quantiles_ref.cpp', ['quantiles']);

interface CppDump {
  k: number;
  n: number;
  numRetained: number;
  isEmpty: boolean;
  isEstimationMode: boolean;
  nreFalse: number;
  nreTrue: number;
  serializedSizeBytes: number;
  reserialized: string;
  min?: Item;
  max?: Item;
  iterItems?: Item[];
  iterWeights?: number[];
  viewItems?: Item[];
  viewCumWeights?: number[];
  rankPoints?: Item[];
  ranksIncl?: number[];
  ranksExcl?: number[];
  fractions?: number[];
  quantilesIncl?: Item[];
  quantilesExcl?: Item[];
  splitPoints?: Item[];
  cdfIncl?: number[];
  cdfExcl?: number[];
  pmfIncl?: number[];
  pmfExcl?: number[];
}

describe.skipIf(cppTool === undefined)('classic Quantiles: TypeScript -> C++ library (quantiles_ref)', () => {
  it('the C++ library reads TypeScript sketches and returns identical results for every query', () => {
    const dir = tempDir('ds-quantiles-cpp-');
    for (const type of ['double', 'float', 'int', 'string'] as const) {
      const all = cases().filter((c) => c.type === type);
      const files = all.map((c) => writeSketch(dir, `${c.name}.sk`, serialize(c.sketch)));
      const out = execFileSync(cppTool!, ['dump', type, ...files], { encoding: 'utf8', maxBuffer: 1 << 28 });
      const dumps = JSON.parse(out) as CppDump[];
      expect(dumps.length).toBe(all.length);
      for (let i = 0; i < all.length; i++) {
        const e = dumps[i]!;
        const ctx = all[i]!.name;
        // query a fresh deserialized copy, in the same order as the C++ program
        const sk = deserialize(type, serialize(all[i]!.sketch));
        expect(sk.getN(), ctx).toBe(e.n);
        expect(sk.getK(), ctx).toBe(e.k);
        expect(sk.getNumRetained(), ctx).toBe(e.numRetained);
        expect(sk.isEstimationMode(), ctx).toBe(e.isEstimationMode);
        expect(sk.getNormalizedRankError(false), ctx).toBe(e.nreFalse);
        expect(sk.getNormalizedRankError(true), ctx).toBe(e.nreTrue);
        if (!e.isEmpty) {
          expect(sk.getMinItem(), ctx).toBe(e.min);
          expect(sk.getMaxItem(), ctx).toBe(e.max);
          const iter = [...sk];
          expect(
            iter.map((x) => x.item),
            ctx,
          ).toEqual(e.iterItems);
          expect(
            iter.map((x) => x.weight),
            ctx,
          ).toEqual(e.iterWeights);
          expect(sk.getSortedView().getItems(), ctx).toEqual(e.viewItems);
          expect(sk.getSortedView().getCumulativeWeights(), ctx).toEqual(e.viewCumWeights);
          expect(
            e.rankPoints!.map((x) => sk.getRank(x, true)),
            ctx,
          ).toEqual(e.ranksIncl);
          expect(
            e.rankPoints!.map((x) => sk.getRank(x, false)),
            ctx,
          ).toEqual(e.ranksExcl);
          expect(sk.getQuantiles(e.fractions!, true), ctx).toEqual(e.quantilesIncl);
          expect(sk.getQuantiles(e.fractions!, false), ctx).toEqual(e.quantilesExcl);
          expect(sk.getCDF(e.splitPoints!, true), ctx).toEqual(e.cdfIncl);
          expect(sk.getCDF(e.splitPoints!, false), ctx).toEqual(e.cdfExcl);
          expect(sk.getPMF(e.splitPoints!, true), ctx).toEqual(e.pmfIncl);
          expect(sk.getPMF(e.splitPoints!, false), ctx).toEqual(e.pmfExcl);
        }
        expect(Buffer.from(serialize(sk)).toString('hex'), ctx).toBe(e.reserialized);
      }
    }
  });
});

/* ------------------------------ optional: datasketches-java ------------------------------ */

const javaJar = javaReferenceJar();

describe.skipIf(javaJar === undefined)('classic Quantiles: TypeScript -> datasketches-java', () => {
  it('Java reads TypeScript doubles and strings sketches and holds exactly the same data', () => {
    const dir = tempDir('ds-quantiles-java-');
    // Java has doubles and generic items sketches (no float or int32 classic quantiles)
    const all = cases().filter((c) => c.type === 'double' || c.type === 'string');
    const lines = all.map((c) => {
      writeSketch(dir, `${c.name}.sk`, serialize(c.sketch));
      return `${c.name}.sk ${c.type}`;
    });
    writeFileSync(join(dir, 'manifest.txt'), lines.join('\n') + '\n');
    const source = resolve(import.meta.dirname, 'java', 'quantiles_reference.java');
    const out = execFileSync('java', ['-cp', javaJar!, source, 'verify', dir], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    });
    const dumps = JSON.parse(out) as JavaDump[];
    expect(dumps.length).toBe(all.length);
    for (let i = 0; i < all.length; i++) {
      const c = all[i]!;
      // n, k, retained items and weights, min, max, re-serialization: exactly equal;
      // Only Java's quantile rounding differs from current C++.
      checkAgainstJava(deserialize(c.type, serialize(c.sketch)), dumps[i]!, c.name);
    }
  });
});
