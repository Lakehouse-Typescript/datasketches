/*
 * Compatibility tests: density sketches serialized by TypeScript are read back by the reference
 * C++ implementation (via the official Python package, compat/python/density_verify.py, using a
 * kernel equal to the C++ default gaussian_kernel), which must see identical points and weights,
 * equal estimates and re-serialize to identical bytes.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../src/common/random';
import { DensitySketch } from '../src/density';
import { pythonAvailable, runPython, tempDir, writeSketch } from './helpers';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

interface Case {
  file: string;
  sketch: DensitySketch;
  queries: number[][];
}

function buildCases(): Case[] {
  const random = new Xoshiro128Random(77);
  const cases: Case[] = [];
  const q3 = [
    [0, 0, 0],
    [1, 1, -1],
    [5, Math.sqrt(5), -5],
    [20, 4, -20],
  ];
  cases.push({ file: 'density_empty.sk', sketch: new DensitySketch({ k: 12, dim: 3, random }), queries: q3 });
  for (const n of [1, 12, 200, 3000]) {
    const sk = new DensitySketch({ k: 12, dim: 3, random });
    for (let i = 0; i < n; ++i) sk.update([i / 10, Math.sqrt(i / 10), -i / 10]);
    cases.push({ file: `density_k12_n${n}.sk`, sketch: sk, queries: q3 });
  }
  const sk2 = new DensitySketch({ k: 40, dim: 2, random });
  for (let i = 0; i < 2000; ++i) sk2.update([Math.sin(i) * 3, Math.cos(i * 0.7) * 2]);
  cases.push({
    file: 'density_k40_dim2.sk',
    sketch: sk2,
    queries: [
      [0, 0],
      [1, -1],
      [2.5, 1.5],
    ],
  });
  const a = new DensitySketch({ k: 16, dim: 3, random });
  const b = new DensitySketch({ k: 16, dim: 3, random });
  for (let i = 0; i < 150; ++i) a.update([i / 15, 1, 2]);
  for (let i = 0; i < 90; ++i) b.update([i / 30, 1.5, 2]);
  a.merge(b);
  cases.push({ file: 'density_merged.sk', sketch: a, queries: q3 });
  const isolated = new DensitySketch({ k: 4, dim: 1, random: new Xoshiro128Random(2) });
  const other = new DensitySketch({ k: 4, dim: 1 });
  isolated.update([0]);
  isolated.update([50]);
  other.update([100]);
  other.update([150]);
  isolated.merge(other);
  cases.push({ file: 'density_isolated.sk', sketch: isolated, queries: [[0], [50], [100], [150]] });
  return cases;
}

describe.skipIf(!pythonAvailable())('density: TypeScript -> C++ (Python bindings)', () => {
  const cases = buildCases();
  const dir = tempDir('ds-density-');
  for (const c of cases) writeSketch(dir, c.file, c.sketch.serialize());
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify(cases.map(({ file, queries }) => ({ file, queries }))),
  );
  let results: Record<string, any> = {};
  // describe.skipIf still collects the suite, so only call the reference when it will run
  beforeAll(() => {
    results = runPython<Record<string, any>>('density_verify.py', [dir]);
  });

  it.each(cases.map((c) => [c.file, c] as const))('%s', (_name, c) => {
    const ref = results[c.file];
    const sk = c.sketch;
    expect(ref).toBeDefined();
    expect(ref.reserialized).toBe(hex(sk.serialize()));
    expect(ref.k).toBe(sk.getK());
    expect(ref.dim).toBe(sk.getDim());
    expect(ref.n).toBe(sk.getN());
    expect(ref.num_retained).toBe(sk.getNumRetained());
    expect(ref.empty).toBe(sk.isEmpty());
    expect(ref.estimation_mode).toBe(sk.isEstimationMode());
    expect(ref.points).toEqual(Array.from(sk, (p) => [Array.from(p.point), p.weight]));
    if (!sk.isEmpty()) {
      c.queries.forEach((q, i) => {
        // glibc exp (reference) and V8 Math.exp may differ in the last bit
        const est = ref.estimates[i] as number;
        expect(Math.abs(sk.getEstimate(q) - est), JSON.stringify(q)).toBeLessThanOrEqual(
          Math.abs(est) * 1e-14,
        );
      });
    }
  });
});
