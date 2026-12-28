/*
 * Kolmogorov-Smirnov test on KLL sketches.
 * Ported from datasketches-cpp kll/test/kolmogorov_smirnov_test.cpp.
 */
import { describe, expect, it } from 'vitest';
import { numberComparator } from '../../src/common/comparator';
import { KolmogorovSmirnov } from '../../src/common/quantiles-sorted-view';
import { Xoshiro128Random } from '../../src/common/random';
import { KllDoublesSketch } from '../../src/kll/index';

/** Standard normal variates (Box-Muller) from a seeded generator. */
function normal(random: Xoshiro128Random): () => number {
  let spare: number | undefined;
  return () => {
    if (spare !== undefined) {
      const s = spare;
      spare = undefined;
      return s;
    }
    let u = 0;
    while (u === 0) u = random.nextDouble();
    const v = random.nextDouble();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
}

function sketches(k: number, seed: number, shift: number): [KllDoublesSketch, KllDoublesSketch] {
  const sketch1 = new KllDoublesSketch({ k, random: new Xoshiro128Random(seed) });
  const sketch2 = new KllDoublesSketch({ k, random: new Xoshiro128Random(seed + 1) });
  const distr = normal(new Xoshiro128Random(seed + 2));
  const n = k * 3 - 1;
  for (let i = 0; i < n; ++i) {
    const x = distr();
    sketch1.update(x + shift);
    sketch2.update(x);
  }
  return [sketch1, sketch2];
}

describe('Kolmogorov-Smirnov with KLL sketches', () => {
  it('empty', () => {
    const sketch1 = new KllDoublesSketch();
    const sketch2 = new KllDoublesSketch();
    expect(KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator)).toBe(0);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.01, numberComparator)).toBe(false);
  });

  it('compares complete CDF jumps when sample sizes differ', () => {
    const a = new KllDoublesSketch();
    const b = new KllDoublesSketch();
    for (let i = 0; i < 50; i++) a.update(7);
    for (let i = 0; i < 100; i++) b.update(7);
    expect(KolmogorovSmirnov.delta(a, b, numberComparator)).toBe(0);
    expect(KolmogorovSmirnov.test(a, b, 0.05, numberComparator)).toBe(false);
  });

  it('preserves real differences at shared values with unequal multiplicities', () => {
    const a = new KllDoublesSketch();
    const b = new KllDoublesSketch();
    for (const x of [1, 1, 2, 3]) a.update(x);
    for (const x of [1, 2, 2, 3, 3, 3, 3, 3]) b.update(x);
    expect(KolmogorovSmirnov.delta(a, b, numberComparator)).toBe(0.375);
    expect(KolmogorovSmirnov.delta(b, a, numberComparator)).toBe(0.375);
  });

  it('same distribution', () => {
    const [sketch1, sketch2] = sketches(200, 1, 0);
    expect(KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator)).toBeLessThanOrEqual(0.02);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.01, numberComparator)).toBe(false);
  });

  it('very different distributions', () => {
    const [sketch1, sketch2] = sketches(200, 2, 100);
    const delta = KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator);
    expect(Math.abs(delta - 1)).toBeLessThanOrEqual(1e-6);
    expect(delta).toBeLessThanOrEqual(1);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.05, numberComparator)).toBe(true);
  });

  it('slightly different distributions', () => {
    const [sketch1, sketch2] = sketches(2000, 3, 0.05);
    const delta = KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator);
    expect(Math.abs(delta - 0.02)).toBeLessThanOrEqual(0.01);
    const threshold = KolmogorovSmirnov.threshold(sketch1, sketch2, 0.05);
    expect(delta > threshold).toBe(false);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.05, numberComparator)).toBe(false);
  });

  it('slightly different distributions, high resolution', () => {
    const [sketch1, sketch2] = sketches(8000, 4, 0.05);
    const delta = KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator);
    expect(Math.abs(delta - 0.02)).toBeLessThanOrEqual(0.01);
    const threshold = KolmogorovSmirnov.threshold(sketch1, sketch2, 0.05);
    expect(delta > threshold).toBe(true);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.05, numberComparator)).toBe(true);
  });
});
