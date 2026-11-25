/*
 * Kolmogorov-Smirnov test with classic Quantiles sketches, ported from datasketches-cpp
 * quantiles/test/kolmogorov_smirnov_test.cpp (seeded normal variates instead of std::normal_distribution).
 */
import { describe, expect, it } from 'vitest';
import { numberComparator } from '../../src/common/comparator';
import { KolmogorovSmirnov } from '../../src/common/quantiles-sorted-view';
import { Xoshiro128Random } from '../../src/common/random';
import { QuantilesDoublesSketch } from '../../src/quantiles/index';

function normal(r: Xoshiro128Random): () => number {
  return () => Math.sqrt(-2 * Math.log(1 - r.nextDouble())) * Math.cos(2 * Math.PI * r.nextDouble());
}

function pair(k: number, shift: number, seed: number): [QuantilesDoublesSketch, QuantilesDoublesSketch] {
  const r = new Xoshiro128Random(seed);
  const distr = normal(r);
  const sketch1 = new QuantilesDoublesSketch({ k, random: r });
  const sketch2 = new QuantilesDoublesSketch({ k, random: r });
  const n = k * 3 - 1;
  for (let i = 0; i < n; i++) {
    const x = distr();
    sketch1.update(x + shift);
    sketch2.update(x);
  }
  return [sketch1, sketch2];
}

describe('Kolmogorov-Smirnov with classic Quantiles sketches', () => {
  it('empty', () => {
    const sketch1 = new QuantilesDoublesSketch();
    const sketch2 = new QuantilesDoublesSketch();
    expect(KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator)).toBe(0);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.01, numberComparator)).toBe(false);
  });

  it('same distribution', () => {
    const [sketch1, sketch2] = pair(128, 0, 1);
    expect(Math.abs(KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator))).toBeLessThanOrEqual(0.02);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.01, numberComparator)).toBe(false);
  });

  it('very different distributions', () => {
    const [sketch1, sketch2] = pair(128, 100, 2);
    const delta = KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator);
    expect(Math.abs(delta - 1)).toBeLessThanOrEqual(1e-6);
    expect(delta).toBeLessThanOrEqual(1);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.05, numberComparator)).toBe(true);
  });

  it('slightly different distributions', () => {
    const [sketch1, sketch2] = pair(1024, 0.05, 3);
    const delta = KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator);
    expect(Math.abs(delta - 0.02)).toBeLessThanOrEqual(0.01);
    const threshold = KolmogorovSmirnov.threshold(sketch1, sketch2, 0.05);
    expect(delta > threshold).toBe(false);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.05, numberComparator)).toBe(false);
  });

  it('slightly different distributions, high resolution', () => {
    const [sketch1, sketch2] = pair(8192, 0.05, 4);
    const delta = KolmogorovSmirnov.delta(sketch1, sketch2, numberComparator);
    expect(Math.abs(delta - 0.02)).toBeLessThanOrEqual(0.01);
    const threshold = KolmogorovSmirnov.threshold(sketch1, sketch2, 0.05);
    expect(delta > threshold).toBe(true);
    expect(KolmogorovSmirnov.test(sketch1, sketch2, 0.05, numberComparator)).toBe(true);
  });
});
