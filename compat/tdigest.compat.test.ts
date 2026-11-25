/*
 * Cross-language compatibility of t-Digest. The C++ t-Digest is deterministic, so:
 * - digests the reference builds from the same input serialize to exactly the same bytes,
 * - the reference reads TypeScript digests (with or without buffered values) and returns
 *   exactly (===) the same query results.
 *
 * - Python (`datasketches` 5.2.0, C++ bindings): compat/python/tdigest_verify.py. That release
 *   predates a C++ fix of get_quantile() interpolation, so quantiles are compared with the C++
 *   program below instead (everything else must match).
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
import { compileCppReference } from './quantiles-cpp';

type DigestType = 'double' | 'float';
type Digest = TDigestDouble | TDigestFloat;

interface Case {
  name: string;
  type: DigestType;
  k: number;
  digest: Digest;
  inputs: number[] | null;
  withBuffer: boolean;
}

const rnd = new Xoshiro128Random(424242);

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
  return { name, type, k, digest: td, inputs: values, withBuffer };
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
  return { name, type, k: target.getK(), digest: target, inputs: null, withBuffer: false };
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
  for (let i = 1; i < 10; i++) {
    const p = conv(lo + ((hi - lo) * i) / 10);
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
  built?: string;
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

describe.skipIf(!pythonAvailable())('t-Digest: TypeScript -> reference (Python bindings)', () => {
  it('the reference builds identical bytes and reads TypeScript digests with identical results', () => {
    const dir = tempDir('ds-tdigest-');
    const all = cases();
    const manifest = all.map((c) => {
      const bytes = c.digest.serialize(c.withBuffer);
      const file = writeSketch(dir, `${c.name}.sk`, bytes);
      // query a TypeScript copy deserialized from the same bytes, like the reference does
      const copy = deserialize(c.type, bytes);
      return { file, type: c.type, k: c.k, inputs: c.inputs, ...points(copy, c.type), copy, bytes };
    });
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest.map(({ copy: _c, bytes: _b, ...m }) => m)));
    const results = runPython<PyResult[]>('tdigest_verify.py', [manifestPath]);
    expect(results.length).toBe(all.length);
    for (let i = 0; i < all.length; i++) {
      const c = all[i]!;
      const m = manifest[i]!;
      const r = results[i]!;
      const td = m.copy;
      const ctx = c.name;
      if (c.inputs !== null) {
        // the digest the reference built from the same input (serialized after compressing)
        const again = newDigest(c.type, c.k);
        for (const x of c.inputs) again.update(x);
        expect(r.built, ctx).toBe(hex(again.serialize()));
      }
      expect(r.k, ctx).toBe(td.getK());
      expect(r.totalWeight, ctx).toBe(td.getTotalWeight());
      expect(r.isEmpty, ctx).toBe(td.isEmpty());
      if (!td.isEmpty()) {
        expect(r.min, ctx).toBe(td.getMinValue());
        expect(r.max, ctx).toBe(td.getMaxValue());
        expect(r.ranks, ctx).toEqual(m.rankPoints.map((x) => td.getRank(x)));
        for (const r of m.fractions) td.getQuantile(r); // same side effects as the reference
        expect(r.cdf, ctx).toEqual(td.getCDF(m.splitPoints));
        expect(r.pmf, ctx).toEqual(td.getPMF(m.splitPoints));
      }
      expect(r.reserialized, ctx).toBe(hex(td.serialize()));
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
          expect(
            e.rankPoints!.map((x) => td.getRank(x)),
            ctx,
          ).toEqual(e.ranks);
          expect(
            e.fractions!.map((r) => td.getQuantile(r)),
            ctx,
          ).toEqual(e.quantiles);
          expect(td.getCDF(e.splitPoints!), ctx).toEqual(e.cdf);
          expect(td.getPMF(e.splitPoints!), ctx).toEqual(e.pmf);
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
