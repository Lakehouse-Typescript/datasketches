/*
 * Cross-language compatibility of t-Digest. The current C++ reference is deterministic, so:
 * - images it builds from the same input match the TypeScript output byte for byte (fixtures),
 * - it reads TypeScript digests and returns query results within four ULPs.
 *
 * - Python (`datasketches` 5.2.0, C++ bindings): compat/python/tdigest_verify.py checks image
 *   reading and round-tripping. Its quantile interpolation is selected explicitly;
 *   float ranks, quantiles, CDF and PMF are compared within 1e-6.
 * - optionally, the C++ library itself: with DATASKETCHES_CPP pointing to a datasketches-cpp
 *   checkout, compat/cpp/tdigest_ref.cpp is compiled and run on the same files.
 * - optionally, datasketches-java: with DATASKETCHES_JAVA_JAR set, compat/java/tdigest_reference.java
 *   reads the double digests; everything must match exactly, quantiles via an emulation of Java's
 *   fma-based interpolation (see test/tdigest/java-semantics.ts).
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../src/common/random';
import { TDigestDouble, TDigestFloat } from '../src/tdigest/index';
import { checkAgainstJava, type JavaTDigestDump } from '../test/tdigest/java-semantics';
import { javaReferenceJar, pythonAvailable, runPython, tempDir, writeSketch } from './helpers';
import { expectFloat32TreeWithinUlps, expectNumericTreeWithinUlps } from './float-assertions';
import { compileCppReference } from './quantiles-cpp';

type DigestType = 'double' | 'float';
type Digest = TDigestDouble | TDigestFloat;

interface Case {
  name: string;
  type: DigestType;
  digest: Digest;
  withBuffer: boolean;
}

const rnd = new Xoshiro128Random(424242);
const PYTHON_FLOAT_QUERY_TOLERANCE = 1e-6;

function expectPythonQueries(
  actual: number[],
  expected: number[],
  type: DigestType,
  context: string,
  query: string,
): void {
  expect(actual.length, `${context} ${query} length`).toBe(expected.length);
  if (type === 'double') {
    expect(actual, `${context} ${query}`).toEqual(expected);
    return;
  }
  let maxDifference = 0;
  for (let i = 0; i < actual.length; i++) {
    maxDifference = Math.max(maxDifference, Math.abs(actual[i]! - expected[i]!));
  }
  expect(maxDifference, `${context} ${query} max absolute difference`).toBeLessThanOrEqual(
    PYTHON_FLOAT_QUERY_TOLERANCE,
  );
}

function newDigest(type: DigestType, k: number): Digest {
  return type === 'double' ? new TDigestDouble({ k }) : new TDigestFloat({ k });
}

function deserialize(type: DigestType, bytes: Uint8Array): Digest {
  return type === 'double' ? TDigestDouble.deserialize(bytes) : TDigestFloat.deserialize(bytes);
}

function gaussian(): number {
  const u = 1 - rnd.nextDouble();
  const v = rnd.nextDouble();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function build(name: string, type: DigestType, k: number, values: number[], withBuffer = false): Case {
  const td = newDigest(type, k);
  for (const x of values) td.update(x);
  return { name, type, digest: td, withBuffer };
}

function series(n: number, f: (i: number) => number): number[] {
  return Array.from({ length: n }, (_, i) => f(i));
}

function merged(name: string, type: DigestType, ks: number[], n: number): Case {
  const target = newDigest(type, ks[0]!);
  for (let p = 1; p < ks.length; p++) {
    const part = newDigest(type, ks[p]!);
    for (let i = 0; i < n; i++) part.update(gaussian() * (p + 1) + p);
    (target as TDigestDouble).merge(part as TDigestDouble);
  }
  return { name, type, digest: target, withBuffer: false };
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const type of ['double', 'float'] as const) {
    out.push(build(`${type}_empty`, type, 100, []));
    out.push(build(`${type}_single`, type, 100, [3.25]));
    out.push(build(`${type}_three`, type, 100, [3, 1, 2]));
    out.push(
      build(
        `${type}_seq`,
        type,
        100,
        series(5000, (i) => i),
      ),
    );
    out.push(
      build(
        `${type}_gauss`,
        type,
        200,
        series(50000, () => gaussian()),
      ),
    );
    out.push(
      build(
        `${type}_k10`,
        type,
        10,
        series(3000, () => rnd.nextDouble()),
      ),
    );
    out.push(
      build(
        `${type}_k500`,
        type,
        500,
        series(30000, () => Math.exp(gaussian() * 2)),
      ),
    );
    out.push(
      build(
        `${type}_dups`,
        type,
        50,
        series(10000, () => Math.floor(rnd.nextDouble() * 7)),
      ),
    );
    out.push(
      build(
        `${type}_buffered`,
        type,
        100,
        series(2500, () => rnd.nextDouble() * 100),
        true,
      ),
    );
    out.push(merged(`${type}_merge`, type, [100, 200, 50, 100], 4000));
  }
  return out;
}

function points(td: Digest, type: DigestType) {
  if (td.isEmpty()) return { rankPoints: [], fractions: [], splitPoints: [] };
  const conv = type === 'float' ? Math.fround : (x: number) => x;
  const lo = td.getMinValue();
  const hi = td.getMaxValue();
  const rankPoints = [conv(lo - 1), lo, hi, conv(hi + 1)];
  for (let i = 1; i < 50; i++) rankPoints.push(conv(lo + ((hi - lo) * i) / 50));
  for (const c of td) rankPoints.push(c.mean);
  const fractions = series(101, (i) => i / 100);
  const splitPoints: number[] = [];
  for (let i = 1; i < 100; i++) {
    const p = conv(lo + ((hi - lo) * i) / 100);
    if (splitPoints.length === 0 || splitPoints[splitPoints.length - 1]! < p) splitPoints.push(p);
  }
  return { rankPoints, fractions, splitPoints };
}

interface PyResult {
  k: number;
  totalWeight: number;
  isEmpty: boolean;
  min?: number;
  max?: number;
  ranks?: number[];
  quantiles?: number[];
  cdf?: number[];
  pmf?: number[];
  reserialized: string;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

describe.skipIf(!pythonAvailable())('t-Digest: TypeScript -> reference (Python bindings)', () => {
  it('the reference reads TypeScript images and preserves their serialized state', () => {
    const dir = tempDir('ds-tdigest-');
    const all = cases();
    const manifest = all.map((c) => {
      const bytes = c.digest.serialize(c.withBuffer);
      const file = writeSketch(dir, `${c.name}.sk`, bytes);
      // query a TypeScript copy deserialized from the same bytes, like the reference does
      const copy = deserialize(c.type, bytes);
      return { file, type: c.type, ...points(copy, c.type), copy, bytes };
    });
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest.map(({ copy: _c, bytes: _b, ...m }) => m)));
    const results = runPython<PyResult[]>('tdigest_verify.py', [manifestPath]);
    expect(results.length).toBe(all.length);
    let differentFromCurrent = 0;
    for (let i = 0; i < all.length; i++) {
      const c = all[i]!;
      const m = manifest[i]!;
      const r = results[i]!;
      const td = m.copy;
      const legacy = { interpolation: 'apache-5.2' } as const;
      const ctx = c.name;
      expect(r.k, ctx).toBe(td.getK());
      expect(r.totalWeight, ctx).toBe(td.getTotalWeight());
      expect(r.isEmpty, ctx).toBe(td.isEmpty());
      if (!td.isEmpty()) {
        expect(r.min, ctx).toBe(td.getMinValue());
        expect(r.max, ctx).toBe(td.getMaxValue());
        expectPythonQueries(
          r.ranks!,
          m.rankPoints.map((x) => td.getRank(x, legacy)),
          c.type,
          ctx,
          'ranks',
        );
        const legacyQuantiles = m.fractions.map((rank) => td.getQuantile(rank, legacy));
        expectPythonQueries(r.quantiles!, legacyQuantiles, c.type, ctx, 'quantiles');
        for (let j = 0; j < m.fractions.length; j++) {
          if (Math.abs(td.getQuantile(m.fractions[j]!) - legacyQuantiles[j]!) > 1e-6) {
            differentFromCurrent++;
          }
        }
        expectPythonQueries(r.cdf!, td.getCDF(m.splitPoints, legacy), c.type, ctx, 'CDF');
        expectPythonQueries(r.pmf!, td.getPMF(m.splitPoints, legacy), c.type, ctx, 'PMF');
      }
      expect(r.reserialized, ctx).toBe(hex(td.serialize()));
    }
    expect(differentFromCurrent).toBeGreaterThan(0);
  });
});

describe.skipIf(!pythonAvailable())('t-Digest: Apache 5.2 -> TypeScript', () => {
  it('reads independently built digests and reproduces both interpolation modes', () => {
    interface NativeCase {
      kind: DigestType;
      k: number;
      n: number;
      pattern: string;
      image: string;
      min: number;
      max: number;
      quantiles: number[];
    }
    const { ranks, cases: native } = runPython<{ ranks: number[]; cases: NativeCase[] }>('tdigest_native.py');
    expect(native).toHaveLength(48);
    for (const c of native) {
      const context = `${c.kind}/${c.k}/${c.n}/${c.pattern}`;
      const digest = deserialize(c.kind, Buffer.from(c.image, 'hex'));
      expect(digest.getTotalWeight(), context).toBe(c.n);
      expect(digest.getMinValue(), context).toBe(c.min);
      expect(digest.getMaxValue(), context).toBe(c.max);
      expectPythonQueries(
        ranks.map((rank) => digest.getQuantile(rank, { interpolation: 'apache-5.2' })),
        c.quantiles,
        c.kind,
        context,
        'quantiles',
      );
      const current = ranks.map((rank) => digest.getQuantile(rank));
      for (let i = 0; i < current.length; i++) {
        expect(current[i], context).toBeGreaterThanOrEqual(c.min);
        expect(current[i], context).toBeLessThanOrEqual(c.max);
        if (i > 0) expect(current[i], context).toBeGreaterThanOrEqual(current[i - 1]!);
      }
    }
  });
});

/* ------------------------------ optional: the C++ library itself ------------------------------ */

const cppTool = compileCppReference('tdigest_ref.cpp', ['tdigest']);

interface CppDump {
  k: number;
  totalWeight: number;
  isEmpty: boolean;
  serializedSizeBytes: number;
  min?: number;
  max?: number;
  means?: number[];
  weights?: number[];
  rankPoints?: number[];
  ranks?: number[];
  fractions?: number[];
  quantiles?: number[];
  splitPoints?: number[];
  cdf?: number[];
  pmf?: number[];
  reserialized: string;
}

describe.skipIf(cppTool === undefined)('t-Digest: TypeScript -> C++ library (tdigest_ref)', () => {
  it('the C++ library reads TypeScript digests and returns identical results for every query', () => {
    const dir = tempDir('ds-tdigest-cpp-');
    for (const type of ['double', 'float'] as const) {
      const all = cases().filter((c) => c.type === type);
      const files = all.map((c) => writeSketch(dir, `${c.name}.sk`, c.digest.serialize(c.withBuffer)));
      const out = execFileSync(cppTool!, ['dump', type, ...files], { encoding: 'utf8', maxBuffer: 1 << 28 });
      const dumps = JSON.parse(out) as CppDump[];
      expect(dumps.length).toBe(all.length);
      for (let i = 0; i < all.length; i++) {
        const e = dumps[i]!;
        const c = all[i]!;
        const ctx = c.name;
        const compareQuery = c.type === 'float' ? expectFloat32TreeWithinUlps : expectNumericTreeWithinUlps;
        const td = deserialize(type, c.digest.serialize(c.withBuffer));
        expect(td.getK(), ctx).toBe(e.k);
        expect(td.getTotalWeight(), ctx).toBe(e.totalWeight);
        expect(td.getSerializedSizeBytes(true), ctx).toBe(e.serializedSizeBytes);
        if (!e.isEmpty) {
          expect(td.getMinValue(), ctx).toBe(e.min);
          expect(td.getMaxValue(), ctx).toBe(e.max);
          const centroids = [...td];
          expect(
            centroids.map((x) => x.mean),
            ctx,
          ).toEqual(e.means);
          expect(
            centroids.map((x) => x.weight),
            ctx,
          ).toEqual(e.weights);
          compareQuery(
            e.rankPoints!.map((x) => td.getRank(x)),
            e.ranks,
            `${ctx} ranks`,
          );
          compareQuery(
            e.fractions!.map((r) => td.getQuantile(r)),
            e.quantiles,
            `${ctx} quantiles`,
          );
          compareQuery(td.getCDF(e.splitPoints!), e.cdf, `${ctx} CDF`);
          compareQuery(td.getPMF(e.splitPoints!), e.pmf, `${ctx} PMF`);
        }
        expect(hex(td.serialize()), ctx).toBe(e.reserialized);
      }
    }
  });
});

/* ------------------------------ optional: datasketches-java ------------------------------ */

const javaJar = javaReferenceJar();

describe.skipIf(javaJar === undefined)('t-Digest: TypeScript -> datasketches-java', () => {
  it('Java reads TypeScript double digests with identical state and query results', () => {
    const dir = tempDir('ds-tdigest-java-');
    // Java has TDigestDouble only; images are written compressed (without buffered values) since
    // Java would compress buffered values with its own merge rules
    const all = cases().filter((c) => c.type === 'double');
    const files = all.map((c) => {
      writeSketch(dir, `${c.name}.sk`, c.digest.serialize());
      return `${c.name}.sk`;
    });
    writeFileSync(join(dir, 'manifest.txt'), files.join('\n') + '\n');
    const source = resolve(import.meta.dirname, 'java', 'tdigest_reference.java');
    const out = execFileSync('java', ['-cp', javaJar!, source, 'verify', dir], {
      encoding: 'utf8',
      maxBuffer: 1 << 28,
    });
    const dumps = JSON.parse(out) as JavaTDigestDump[];
    expect(dumps.length).toBe(all.length);
    for (let i = 0; i < all.length; i++) {
      const c = all[i]!;
      checkAgainstJava(TDigestDouble.deserialize(c.digest.serialize()), dumps[i]!, c.name);
    }
  });
});
