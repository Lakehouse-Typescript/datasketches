/*
 * Fixture tests: density sketches serialized by the reference C++ implementation
 * (compat/cpp/density_fixtures.cpp, default gaussian_kernel) deserialize here with identical
 * points, weights and estimates; sketches without compaction serialize to identical bytes.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../../src/common/random';
import { DensityFloatSketch, DensitySketch } from '../../src/density';

const DIR = join(import.meta.dirname, '..', 'fixtures', 'density');
const load = (name: string): Uint8Array => new Uint8Array(readFileSync(join(DIR, `${name}.sk`)));
const expected = JSON.parse(readFileSync(join(DIR, 'density_expected.json'), 'utf8')) as Record<string, any>;

describe('density fixtures from C++', () => {
  it.each(Object.keys(expected))('%s deserializes with identical contents and estimates', (name) => {
    const exp = expected[name];
    const bytes = load(name);
    const isFloat = name.startsWith('density_float');
    const sk = isFloat
      ? DensityFloatSketch.deserialize(bytes, { random: new Xoshiro128Random(1) })
      : DensitySketch.deserialize(bytes, { random: new Xoshiro128Random(1) });
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getDim()).toBe(exp.dim);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getNumRetained()).toBe(exp.num_retained);
    expect(sk.isEstimationMode()).toBe(exp.estimation_mode);
    expect(sk.isEmpty()).toBe(exp.n === 0);
    const points = Array.from(sk as Iterable<{ point: ArrayLike<number>; weight: number }>, (p) => [
      Array.from(p.point),
      p.weight,
    ]);
    expect(points).toEqual(exp.points);
    // Math.exp (V8) and glibc exp may differ in the last bit, so allow a few ulps
    for (const [q, est] of exp.estimates as [number[], number][]) {
      const got = sk.getEstimate(q);
      expect(Math.abs(got - est), JSON.stringify(q)).toBeLessThanOrEqual(Math.abs(est) * 1e-14);
    }
    expect(sk.serialize()).toEqual(bytes);
    expect(sk.getSerializedSizeBytes()).toBe(bytes.length);
  });

  it('sketches without compaction built here are byte-identical to C++', () => {
    for (const n of [0, 1, 10]) {
      const d = new DensitySketch({ k: 10, dim: 3 });
      const f = new DensityFloatSketch({ k: 10, dim: 3 });
      for (let i = 0; i < n; ++i) {
        d.update([i, Math.sqrt(i), -i]);
        f.update([i, Math.fround(Math.sqrt(i)), -i]);
      }
      expect(d.serialize()).toEqual(load(`density_double_k10_n${n}`));
      expect(f.serialize()).toEqual(load(`density_float_k10_n${n}`));
    }
  });
});

describe('density fixtures from the released Python package (legacy family id 19)', () => {
  const legacy = JSON.parse(readFileSync(join(DIR, 'density_python_expected.json'), 'utf8')) as Record<
    string,
    any
  >;

  it.each(Object.keys(legacy))('%s deserializes with identical contents', (name) => {
    const exp = legacy[name];
    const bytes = load(name);
    expect(bytes[2]).toBe(19);
    const sk = DensitySketch.deserialize(bytes);
    expect(sk.getK()).toBe(exp.k);
    expect(sk.getDim()).toBe(exp.dim);
    expect(sk.getN()).toBe(exp.n);
    expect(sk.getNumRetained()).toBe(exp.num_retained);
    expect(sk.isEstimationMode()).toBe(exp.estimation_mode);
    expect(Array.from(sk, (p) => [Array.from(p.point), p.weight])).toEqual(exp.points);
    for (const [q, est] of exp.estimates as [number[], number][]) {
      expect(Math.abs(sk.getEstimate(q) - est)).toBeLessThanOrEqual(Math.abs(est) * 1e-14);
    }
    // re-serialized with the current family id 23, otherwise identical
    const out = sk.serialize();
    expect(out[2]).toBe(23);
    out[2] = 19;
    expect(out).toEqual(bytes);
  });
});
