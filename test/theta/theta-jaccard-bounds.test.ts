/*
 * Jaccard similarity tests (ported from datasketches-cpp theta/test/theta_jaccard_similarity_test.cpp),
 * bit packing tests (bit_packing_test.cpp) and tests of the bounds and formatting helpers.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BinomialBounds,
  BoundsOnRatiosInSampledSets,
  BoundsOnRatiosInThetaSketchedSets,
  ThetaIntersection,
  ThetaJaccardSimilarity,
  UpdateThetaSketch,
} from '../../src/theta/index';
import { BoundsBinomialProportions } from '../../src/common/bounds-binomial-proportions';
import { BitReader, BitWriter, wholeBytesToHoldBits } from '../../src/theta/bit-packing';
import { formatDouble } from '../../src/common/format';
import {
  ceilingPowerOf2U32,
  lgSizeFromCount,
  log2U32,
  startingSubMultiple,
} from '../../src/theta/theta-constants';
import { FIXTURES } from './fixture-helpers';

function sketchOf(start: number, count: number, options = {}): UpdateThetaSketch {
  const sk = new UpdateThetaSketch(options);
  for (let i = 0; i < count; i++) sk.update(start + i);
  return sk;
}

describe('ThetaJaccardSimilarity', () => {
  it('empty', () => {
    expect(ThetaJaccardSimilarity.jaccard(new UpdateThetaSketch(), new UpdateThetaSketch())).toEqual([
      1, 1, 1,
    ]);
    expect(ThetaJaccardSimilarity.exactlyEqual(new UpdateThetaSketch(), new UpdateThetaSketch())).toBe(true);
    expect(ThetaJaccardSimilarity.jaccard(sketchOf(0, 10), new UpdateThetaSketch())).toEqual([0, 0, 0]);
    expect(ThetaJaccardSimilarity.exactlyEqual(sketchOf(0, 10), new UpdateThetaSketch())).toBe(false);
  });

  it('same sketch exact mode', () => {
    const sk = sketchOf(0, 1000);
    expect(ThetaJaccardSimilarity.jaccard(sk, sk)).toEqual([1, 1, 1]);
    expect(ThetaJaccardSimilarity.jaccard(sk.compact(), sk.compact())).toEqual([1, 1, 1]);
    expect(ThetaJaccardSimilarity.exactlyEqual(sk, sk.compact())).toBe(true);
  });

  it('full overlap exact mode', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(0, 1000);
    expect(ThetaJaccardSimilarity.jaccard(a, b)).toEqual([1, 1, 1]);
    expect(ThetaJaccardSimilarity.jaccard(a.compact(), b.compact())).toEqual([1, 1, 1]);
  });

  it('disjoint exact mode', () => {
    const a = sketchOf(0, 1000);
    const b = sketchOf(1000, 1000);
    expect(ThetaJaccardSimilarity.jaccard(a, b)).toEqual([0, 0, 0]);
    expect(ThetaJaccardSimilarity.jaccard(a.compact(), b.compact())).toEqual([0, 0, 0]);
  });

  for (const seed of [9001, 123]) {
    it(`half overlap estimation mode, seed ${seed}`, () => {
      const a = sketchOf(0, 10000, { seed });
      const b = sketchOf(5000, 10000, { seed });
      for (const jc of [
        ThetaJaccardSimilarity.jaccard(a, b, seed),
        ThetaJaccardSimilarity.jaccard(a.compact(), b.compact(), seed),
      ]) {
        for (const v of jc) expect(Math.abs(v - 0.33)).toBeLessThanOrEqual(0.01);
      }
      expect(() => ThetaJaccardSimilarity.jaccard(a, b, seed === 123 ? 9001 : 123)).toThrow(Error);
    });
  }

  // The distribution is quite tight, about +/- 0.7%.
  for (const seed of [9001, 1234]) {
    it(`similarity test, seed ${seed}`, () => {
      const u1 = 1 << 20;
      const u2 = Math.trunc(u1 * 0.95);
      const threshold = 0.943;
      const expected = sketchOf(0, u1, { lgK: 12, seed });
      const actual = sketchOf(0, u2, { lgK: 12, seed });
      expect(ThetaJaccardSimilarity.similarityTest(actual, expected, threshold, seed)).toBe(true);
      expect(ThetaJaccardSimilarity.similarityTest(actual, actual, threshold, seed)).toBe(true);
    });
  }

  // The distribution is much looser here, about +/- 14%.
  for (const seed of [9001, 1234]) {
    it(`dissimilarity test, seed ${seed}`, () => {
      const u1 = 1 << 20;
      const u2 = Math.trunc(u1 * 0.05);
      const threshold = 0.061;
      const expected = sketchOf(0, u1, { lgK: 12, seed });
      const actual = sketchOf(0, u2, { lgK: 12, seed });
      expect(ThetaJaccardSimilarity.dissimilarityTest(actual, expected, threshold, seed)).toBe(true);
      expect(ThetaJaccardSimilarity.dissimilarityTest(actual, actual, threshold, seed)).toBe(false);
    });
  }
});

describe('BoundsOnRatiosInThetaSketchedSets', () => {
  it('bounds an intersection over its union', () => {
    const a = sketchOf(0, 20000);
    const b = sketchOf(10000, 20000);
    const inter = new ThetaIntersection();
    inter.update(a);
    inter.update(b);
    const i = inter.getResult();
    const lb = BoundsOnRatiosInThetaSketchedSets.lowerBoundForBOverA(a, i);
    const est = BoundsOnRatiosInThetaSketchedSets.estimateOfBOverA(a, i);
    const ub = BoundsOnRatiosInThetaSketchedSets.upperBoundForBOverA(a, i);
    expect(lb).toBeLessThanOrEqual(est);
    expect(ub).toBeGreaterThanOrEqual(est);
    expect(Math.abs(est - 0.5)).toBeLessThan(0.05);
    // theta of B must not exceed theta of A
    expect(() => BoundsOnRatiosInThetaSketchedSets.estimateOfBOverA(i, sketchOf(0, 10))).toThrow(RangeError);
  });

  it('counts A below the theta of B when B was intersected with a coarser sketch', () => {
    // A (lgK 12) and a coarser sketch C (lgK 8): B = A ∩ C has C's smaller theta, so only A's
    // entries below theta(B) may be counted against B
    const a = new UpdateThetaSketch({ lgK: 12 });
    const c = new UpdateThetaSketch({ lgK: 8 });
    for (let i = 0; i < 100_000; i++) a.update(i);
    for (let i = 50_000; i < 150_000; i++) c.update(i);
    const inter = new ThetaIntersection();
    inter.update(a);
    inter.update(c);
    const b = inter.getResult();
    expect(b.getTheta64()).toBeLessThan(a.getTheta64());
    let below = 0;
    for (const h of a.compact()) if (h < b.getTheta64()) below++;
    expect(BoundsOnRatiosInThetaSketchedSets.estimateOfBOverA(a, b)).toBe(b.getNumRetained() / below);
    const lb = BoundsOnRatiosInThetaSketchedSets.lowerBoundForBOverA(a, b);
    const ub = BoundsOnRatiosInThetaSketchedSets.upperBoundForBOverA(a, b);
    expect(lb).toBeLessThanOrEqual(0.5);
    expect(ub).toBeGreaterThanOrEqual(0.5);
    // the reversed order is invalid, with an accurate message
    expect(() => BoundsOnRatiosInThetaSketchedSets.estimateOfBOverA(b, a)).toThrow(
      /the theta of B must be <= the theta of A/,
    );
  });

  it('special cases', () => {
    const empty = new UpdateThetaSketch();
    expect(BoundsOnRatiosInThetaSketchedSets.lowerBoundForBOverA(empty, empty)).toBe(0);
    expect(BoundsOnRatiosInThetaSketchedSets.upperBoundForBOverA(empty, empty)).toBe(1);
    expect(BoundsOnRatiosInThetaSketchedSets.estimateOfBOverA(empty, empty)).toBe(0.5);
  });
});

describe('bounds helpers', () => {
  it('binomial bounds validate arguments', () => {
    expect(() => BinomialBounds.getLowerBound(10, 0, 1)).toThrow(RangeError);
    expect(() => BinomialBounds.getLowerBound(10, 1.1, 1)).toThrow(RangeError);
    expect(() => BinomialBounds.getUpperBound(10, 0.5, 0)).toThrow(RangeError);
    expect(() => BinomialBounds.getUpperBound(10, 0.5, 4)).toThrow(RangeError);
    expect(() => BinomialBounds.getUpperBound(-1, 0.5, 1)).toThrow(RangeError);
    expect(BinomialBounds.getLowerBound(10, 1, 2)).toBe(10);
    expect(BinomialBounds.getUpperBound(10, 1, 2)).toBe(10);
  });

  it('binomial bounds bracket the estimate', () => {
    for (const n of [0, 1, 2, 7, 50, 119, 120, 121, 1000, 100000]) {
      for (const theta of [0.9, 0.5, 0.1, 0.001]) {
        const est = n / theta;
        for (const sd of [1, 2, 3]) {
          const lb = BinomialBounds.getLowerBound(n, theta, sd);
          const ub = BinomialBounds.getUpperBound(n, theta, sd);
          expect(lb).toBeLessThanOrEqual(est);
          expect(ub).toBeGreaterThanOrEqual(est);
          expect(lb).toBeGreaterThanOrEqual(n === 0 ? 0 : Math.min(n, est));
          if (sd > 1) {
            expect(lb).toBeLessThanOrEqual(BinomialBounds.getLowerBound(n, theta, sd - 1));
            expect(ub).toBeGreaterThanOrEqual(BinomialBounds.getUpperBound(n, theta, sd - 1));
          }
        }
      }
    }
  });

  it('bounds on binomial proportions validate arguments', () => {
    expect(() => BoundsBinomialProportions.approximateLowerBoundOnP(-1, 0, 1)).toThrow(RangeError);
    expect(() => BoundsBinomialProportions.approximateLowerBoundOnP(5, 6, 1)).toThrow(RangeError);
    expect(() => BoundsBinomialProportions.approximateUpperBoundOnP(5, 6, 1)).toThrow(RangeError);
    expect(() => BoundsBinomialProportions.estimateUnknownP(5, 6)).toThrow(RangeError);
    expect(BoundsBinomialProportions.estimateUnknownP(0, 0)).toBe(0.5);
    expect(BoundsBinomialProportions.approximateLowerBoundOnP(0, 0, 2)).toBe(0);
    expect(BoundsBinomialProportions.approximateUpperBoundOnP(0, 0, 2)).toBe(1);
    expect(BoundsBinomialProportions.erf(0)).toBe(0);
    expect(BoundsBinomialProportions.normalCdf(0)).toBe(0.5);
  });

  it('bounds on ratios in sampled sets validate arguments', () => {
    expect(() => BoundsOnRatiosInSampledSets.lowerBoundForBOverA(-1, 0, 0.5)).toThrow(RangeError);
    expect(() => BoundsOnRatiosInSampledSets.lowerBoundForBOverA(5, 6, 0.5)).toThrow(RangeError);
    expect(() => BoundsOnRatiosInSampledSets.upperBoundForBOverA(5, 2, 0)).toThrow(RangeError);
    expect(() => BoundsOnRatiosInSampledSets.upperBoundForBOverA(5, 2, 1.5)).toThrow(RangeError);
    expect(BoundsOnRatiosInSampledSets.lowerBoundForBOverA(10, 5, 1)).toBe(0.5);
    expect(BoundsOnRatiosInSampledSets.upperBoundForBOverA(0, 0, 0.5)).toBe(1);
    expect(BoundsOnRatiosInSampledSets.getEstimateOfBOverA(0, 0)).toBe(0.5);
    expect(BoundsOnRatiosInSampledSets.estimateOfA(10, 0.5)).toBe(20);
    expect(BoundsOnRatiosInSampledSets.estimateOfB(10, 0.5)).toBe(20);
  });
});

describe('bit packing', () => {
  const IGOLDEN64 = 0x9e3779b97f4a7c13n;
  const MASK64 = (1n << 64n) - 1n;

  function packAll(values: bigint[], bits: number): Uint8Array {
    const out = new Uint8Array(wholeBytesToHoldBits(values.length * bits));
    const w = new BitWriter(out, 0);
    for (const v of values) w.write(Number(v >> 32n), Number(v & 0xffffffffn), bits);
    expect(w.flush()).toBe(out.length);
    return out;
  }

  function unpackAll(bytes: Uint8Array, n: number, bits: number): bigint[] {
    const r = new BitReader(bytes, 0);
    const out: bigint[] = [];
    for (let i = 0; i < n; i++) {
      r.read(bits);
      out.push((BigInt(r.hi) << 32n) | BigInt(r.lo));
    }
    return out;
  }

  it('pack unpack bits round trip for every width', () => {
    let value = 0xaa55aa55aa55aa55n;
    for (let m = 0; m < 200; m++) {
      for (let bits = 1; bits <= 64; bits++) {
        const mask = (1n << BigInt(bits)) - 1n;
        const n = 1 + (m % 17);
        const input: bigint[] = [];
        for (let i = 0; i < n; i++) {
          input.push(value & mask);
          value = (value + IGOLDEN64) & MASK64;
        }
        expect(unpackAll(packAll(input, bits), n, bits)).toEqual(input);
      }
    }
  });

  it('packs the same bytes as the C++ block and single packers', () => {
    const fx = JSON.parse(readFileSync(join(FIXTURES, 'theta_bit_packing.json'), 'utf8')) as {
      bitPacking: { bits: number; values: string[]; hex: string }[];
    };
    expect(fx.bitPacking.length).toBe(63);
    for (const { bits, values, hex } of fx.bitPacking) {
      const input = values.map((v) => BigInt(v));
      // a block of 8 values is byte aligned, followed by 5 values packed one by one
      const block = packAll(input.slice(0, 8), bits);
      const tail = packAll(input.slice(8), bits);
      const bytes = new Uint8Array([...block, ...tail]);
      expect(Buffer.from(bytes).toString('hex')).toBe(hex);
      expect(unpackAll(block, 8, bits)).toEqual(input.slice(0, 8));
      expect(unpackAll(tail, 5, bits)).toEqual(input.slice(8));
    }
  });
});

describe('helpers', () => {
  it('formats doubles like C++ iostreams', () => {
    const cases: [number, string][] = [
      [0, '0'],
      [-0, '-0'],
      [1, '1'],
      [1.5, '1.5'],
      [0.531700444213199, '0.5317'],
      [8166.25234614053, '8166.25'],
      [10013.156953213305, '10013.2'],
      [100000, '100000'],
      [1000000, '1e+06'],
      [1234567, '1.23457e+06'],
      [123456.5, '123456'], // round half to even on the exact value
      [123457.5, '123458'],
      [0.0001, '0.0001'],
      [0.00001, '1e-05'],
      [0.000123456789, '0.000123457'],
      [-2.5e-10, '-2.5e-10'],
      [999999.5, '1e+06'],
      [9.9999949, '9.99999'],
      [1e300, '1e+300'],
      [5e-324, '4.94066e-324'],
      [NaN, 'nan'],
      [Infinity, 'inf'],
      [-Infinity, '-inf'],
    ];
    for (const [x, s] of cases) expect([x, formatDouble(x)]).toEqual([x, s]);
  });

  it('C++ integer helpers', () => {
    expect(log2U32(0)).toBe(0);
    expect(log2U32(1)).toBe(0);
    expect(log2U32(1024)).toBe(10);
    expect(log2U32(1025)).toBe(10);
    expect(ceilingPowerOf2U32(0)).toBe(0);
    expect(ceilingPowerOf2U32(1)).toBe(1);
    expect(ceilingPowerOf2U32(3)).toBe(4);
    expect(ceilingPowerOf2U32(4096)).toBe(4096);
    expect(ceilingPowerOf2U32(4097)).toBe(8192);
    expect(lgSizeFromCount(100, 15 / 16)).toBe(7);
    expect(lgSizeFromCount(121, 15 / 16)).toBe(8);
    expect(lgSizeFromCount(1, 15 / 16)).toBe(1);
    expect(startingSubMultiple(13, 5, 3)).toBe(7);
    expect(startingSubMultiple(13, 5, 0)).toBe(13);
    expect(startingSubMultiple(5, 5, 3)).toBe(5);
  });
});
