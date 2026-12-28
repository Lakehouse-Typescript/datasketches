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
  it('compares whole jumps in both CDFs when samples repeat the same value', () => {
    const left = new QuantilesDoublesSketch({ k: 1024 });
    const right = new QuantilesDoublesSketch({ k: 1024 });
    for (let i = 0; i < 100; i++) left.update(1);
    for (let i = 0; i < 1000; i++) right.update(1);
    expect(KolmogorovSmirnov.delta(left, right, numberComparator)).toBe(0);
    expect(KolmogorovSmirnov.test(left, right, 0.05, numberComparator)).toBe(false);
  });

  it('matches the largest difference in inclusive ranks for weighted, overlapping samples', () => {
    const left = new QuantilesDoublesSketch({ k: 16, random: new Xoshiro128Random(1) });
    const right = new QuantilesDoublesSketch({ k: 16, random: new Xoshiro128Random(2) });
    for (let i = 0; i < 233; i++) left.update(i % 5);
    for (let i = 0; i < 524; i++) right.update(1 + (i % 4));
    const gaps = [0, 1, 2, 3, 4].map((x) => Math.abs(left.getRank(x) - right.getRank(x)));
    expect(KolmogorovSmirnov.delta(left, right, numberComparator)).toBe(Math.max(...gaps));
    expect(KolmogorovSmirnov.delta(right, left, numberComparator)).toBe(Math.max(...gaps));
  });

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
