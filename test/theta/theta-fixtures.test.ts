/*
 * Fixture tests: sketches serialized by the reference C++ implementation
 * (compat/cpp/theta_fixtures.cpp) and the Java library (C++ theta/test/*.sk).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BinomialBounds,
  BoundsOnRatiosInSampledSets,
  CompactThetaSketch,
  ThetaJaccardSimilarity,
  UpdateThetaSketch,
} from '../../src/theta/index';
import { BoundsBinomialProportions } from '../../src/common/bounds-binomial-proportions';
import {
  FIXTURES,
  actualValues,
  build,
  buildInput,
  computeCase,
  loadCases,
  readFixture,
  type Expected,
} from './fixture-helpers';

const cases = loadCases();

function sorted(sk: Iterable<bigint>): bigint[] {
  return [...sk].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

describe('theta fixtures from C++', () => {
  for (const c of cases) {
    if (c.type === 'jaccard') {
      it(`${c.name}: jaccard`, () => {
        const a = buildInput(c.a);
        const b = buildInput(c.b);
        const seed = BigInt(c.seed);
        expect(ThetaJaccardSimilarity.jaccard(a, b, seed)).toEqual(c.jaccard);
        expect(ThetaJaccardSimilarity.exactlyEqual(a, b, seed)).toBe(c.exactlyEqual);
      });
      continue;
    }
    it(`${c.name}: TS-built result is byte-identical with identical values`, () => {
      const result = computeCase(c);
      expect(actualValues(result)).toEqual(c.expected);
      expect(result.serialize()).toEqual(readFixture(c.file!));
      if (c.fileV4) {
        expect(result.serializeCompressed()).toEqual(readFixture(c.fileV4));
        expect(result.getSerializedSizeBytes(true)).toBe(readFixture(c.fileV4).length);
      } else {
        expect(result.serializeCompressed()).toEqual(readFixture(c.file!));
      }
      expect(result.getSerializedSizeBytes()).toBe(readFixture(c.file!).length);
      if (c.type === 'update') {
        const sk = build(c.spec);
        expect(actualValues(sk)).toEqual(c.update);
        expect(sk.toString()).toBe(c.toString);
      }
    });

    it(`${c.name}: deserialized reference bytes have identical values and round trip`, () => {
      const seed = BigInt(c.type === 'update' ? c.spec.seed : c.seed);
      const files = [c.file!, ...(c.fileV4 ? [c.fileV4] : [])];
      const exp: Expected = { ...c.expected };
      if (exp.empty) {
        // theta is not serialized for an empty sketch
        exp.theta64 = '9223372036854775807';
        exp.theta = 1;
      }
      for (const f of files) {
        const bytes = readFixture(f);
        const sk = CompactThetaSketch.deserialize(bytes, { seed });
        expect(actualValues(sk)).toEqual(exp);
        if (f === c.fileV4) expect(sk.serializeCompressed()).toEqual(bytes);
        else expect(sk.serialize()).toEqual(bytes);
        expect(sorted(sk)).toEqual(sorted(computeCase(c)));
      }
    });
  }
});

describe('theta fixtures from Java', () => {
  it('deserializes v1 and v2 empty sketches', () => {
    for (const f of ['theta_compact_empty_from_java_v1.sk', 'theta_compact_empty_from_java_v2.sk']) {
      const sk = CompactThetaSketch.deserialize(readFixture(f));
      expect(sk.isEmpty()).toBe(true);
      expect(sk.isEstimationMode()).toBe(false);
      expect(sk.getNumRetained()).toBe(0);
      expect(sk.getTheta()).toBe(1.0);
      expect(sk.getEstimate()).toBe(0.0);
      expect(sk.getLowerBound(1)).toBe(0.0);
      expect(sk.getUpperBound(1)).toBe(0.0);
    }
  });

  it('deserializes v1 and v2 estimation sketches identical to a TS-built sketch', () => {
    const update = new UpdateThetaSketch();
    for (let i = 0; i < 8192; i++) update.update(i);
    const compact = update.compact();
    for (const f of [
      'theta_compact_estimation_from_java_v1.sk',
      'theta_compact_estimation_from_java_v2.sk',
    ]) {
      const sk = CompactThetaSketch.deserialize(readFixture(f));
      expect(sk.isEmpty()).toBe(false);
      expect(sk.isEstimationMode()).toBe(true);
      expect(sk.isOrdered()).toBe(true);
      expect(sk.getNumRetained()).toBe(4342);
      expect(sk.getTheta()).toBeCloseTo(0.531700444213199, 10);
      expect(sk.getEstimate()).toBeCloseTo(8166.25234614053, 10);
      expect(sk.getLowerBound(2)).toBeCloseTo(7996.956955317471, 10);
      expect(sk.getUpperBound(2)).toBeCloseTo(8339.090301078124, 10);
      // the same construction process in Java must have produced exactly the same sketch
      expect(sk.getNumRetained()).toBe(update.getNumRetained());
      expect(sk.getTheta()).toBe(update.getTheta());
      expect(sk.getEstimate()).toBe(update.getEstimate());
      for (const n of [1, 2, 3]) {
        expect(sk.getLowerBound(n)).toBe(update.getLowerBound(n));
        expect(sk.getUpperBound(n)).toBe(update.getUpperBound(n));
      }
      expect([...sk]).toEqual([...compact]);
      // re-serialized in the current format, it is what the TS sketch serializes to
      expect(sk.serialize()).toEqual(compact.serialize());
    }
  });
});

interface BoundsFixtures {
  binomialBounds: [number, number, number, number, number][];
  binomialProportions: [number, number, number, number, number, number][];
  erf: [number, number, number][];
  sampledSets: [number, number, number, number, number, number][];
}

describe('bounds helpers match C++ exactly', () => {
  const b = JSON.parse(readFileSync(join(FIXTURES, 'theta_bounds.json'), 'utf8')) as BoundsFixtures;

  it('binomial bounds', () => {
    for (const [n, theta, sd, lb, ub] of b.binomialBounds) {
      expect([n, theta, sd, BinomialBounds.getLowerBound(n, theta, sd)]).toEqual([n, theta, sd, lb]);
      expect([n, theta, sd, BinomialBounds.getUpperBound(n, theta, sd)]).toEqual([n, theta, sd, ub]);
    }
  });

  // These go through exp / pow. The library uses correctly rounded versions (src/common/cr-math.ts)
  // so results are identical on every JavaScript engine; glibc, which produced the fixtures, is
  // not correctly rounded for a few inputs. Only the documented cases below may differ.
  function close(actual: number, expected: number, label: string, mismatches: string[]): void {
    if (actual === expected) return;
    mismatches.push(label);
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-14 * Math.abs(expected));
  }

  it('bounds on binomial proportions', () => {
    const mismatches: string[] = [];
    for (const [n, k, sd, lb, ub, est] of b.binomialProportions) {
      close(
        BoundsBinomialProportions.approximateLowerBoundOnP(n, k, sd),
        lb,
        `lb ${n} ${k} ${sd}`,
        mismatches,
      );
      close(
        BoundsBinomialProportions.approximateUpperBoundOnP(n, k, sd),
        ub,
        `ub ${n} ${k} ${sd}`,
        mismatches,
      );
      expect(BoundsBinomialProportions.estimateUnknownP(n, k)).toBe(est);
    }
    // glibc exp(0.7754217512211915) = 2.1715077701369854, 1 ulp above the correctly rounded
    // 2.171507770136985 (verified with 60-digit arithmetic), so the C++ value is off by 1 ulp
    expect(mismatches).toEqual(['ub 37 10 2.3']);
    for (const [x, erf, cdf] of b.erf) {
      expect(BoundsBinomialProportions.erf(x)).toBe(erf);
      expect(BoundsBinomialProportions.normalCdf(x)).toBe(cdf);
    }
  });

  it('bounds on ratios in sampled sets', () => {
    const mismatches: string[] = [];
    for (const [a, bb, f, lb, ub, est] of b.sampledSets) {
      close(BoundsOnRatiosInSampledSets.lowerBoundForBOverA(a, bb, f), lb, `lb ${a} ${bb} ${f}`, mismatches);
      close(BoundsOnRatiosInSampledSets.upperBoundForBOverA(a, bb, f), ub, `ub ${a} ${bb} ${f}`, mismatches);
      expect(BoundsOnRatiosInSampledSets.getEstimateOfBOverA(a, bb)).toBe(est);
    }
    expect(mismatches).toEqual([]);
  });
});
