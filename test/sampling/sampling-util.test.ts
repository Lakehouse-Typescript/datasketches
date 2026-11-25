/* Unit tests for the sampling helpers (bounds on binomial proportions, sizing, formatting). */
import { describe, expect, it } from 'vitest';
import { formatDouble } from '../../src/common/format';
import { Xoshiro128Random } from '../../src/common/random';
import {
  approximateLowerBoundOnP,
  approximateUpperBoundOnP,
  ceilLog2,
  erf,
  getAdjustedSize,
  nextDoubleExcludeZero,
  nextInt,
  normalCdf,
  startingSubMultiple,
} from '../../src/sampling/sampling-util';

describe('bounds on binomial proportions', () => {
  it('handles the special cases like the reference', () => {
    expect(approximateLowerBoundOnP(0, 0, 2)).toBe(0);
    expect(approximateUpperBoundOnP(0, 0, 2)).toBe(1);
    expect(approximateLowerBoundOnP(10, 0, 2)).toBe(0);
    expect(approximateUpperBoundOnP(10, 10, 2)).toBe(1);
    expect(() => approximateLowerBoundOnP(5, 6, 2)).toThrow(RangeError);
    expect(() => approximateUpperBoundOnP(5, 6, 2)).toThrow(RangeError);
    const delta = normalCdf(-2);
    expect(approximateLowerBoundOnP(10, 1, 2)).toBe(1 - Math.pow(1 - delta, 1 / 10));
    expect(approximateLowerBoundOnP(10, 10, 2)).toBe(Math.pow(delta, 1 / 10));
    expect(approximateUpperBoundOnP(10, 9, 2)).toBe(Math.pow(1 - delta, 1 / 10));
    expect(approximateUpperBoundOnP(10, 0, 2)).toBe(1 - Math.pow(delta, 1 / 10));
  });

  it('brackets the point estimate', () => {
    for (const n of [2, 5, 20, 100, 1000]) {
      for (let k = 0; k <= n; k += Math.max(1, Math.floor(n / 7))) {
        const lb = approximateLowerBoundOnP(n, k, 2);
        const ub = approximateUpperBoundOnP(n, k, 2);
        expect(lb).toBeLessThanOrEqual(k / n + 1e-15);
        expect(ub).toBeGreaterThanOrEqual(k / n - 1e-15);
        expect(lb).toBeGreaterThanOrEqual(0);
        expect(ub).toBeLessThanOrEqual(1);
      }
    }
  });

  it('erf approximation and normal cdf', () => {
    expect(erf(0)).toBe(0);
    expect(erf(-1)).toBe(-erf(1));
    expect(Math.abs(erf(1) - 0.8427007929497149)).toBeLessThan(1e-6);
    expect(Math.abs(normalCdf(1.959963984540054) - 0.975)).toBeLessThan(1e-6);
  });
});

describe('sizing helpers', () => {
  it('getAdjustedSize / startingSubMultiple / ceilLog2', () => {
    expect(getAdjustedSize(100, 64)).toBe(100);
    expect(getAdjustedSize(100, 32)).toBe(32);
    expect(startingSubMultiple(10, 3, 4)).toBe(4);
    expect(startingSubMultiple(12, 3, 4)).toBe(6);
    expect(startingSubMultiple(3, 3, 4)).toBe(4);
    expect(startingSubMultiple(12, 0, 4)).toBe(12);
    expect(ceilLog2(1)).toBe(0);
    expect(ceilLog2(2)).toBe(1);
    expect(ceilLog2(3)).toBe(2);
    expect(ceilLog2(1024)).toBe(10);
    expect(ceilLog2(1025)).toBe(11);
    expect(ceilLog2(2 ** 31)).toBe(31);
  });

  it('random helpers stay in range', () => {
    const r = new Xoshiro128Random(1);
    for (let i = 0; i < 1000; ++i) {
      const v = nextInt(r, 7);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(7);
      expect(nextDoubleExcludeZero(r)).toBeGreaterThan(0);
    }
    const one = { nextDouble: () => 1 - 2 ** -53 };
    expect(nextInt(one, 3)).toBe(2);
    let calls = 0;
    const zeroFirst = { nextDouble: () => (calls++ === 0 ? 0 : 0.25) };
    expect(nextDoubleExcludeZero(zeroFirst)).toBe(0.25);
  });
});

describe('formatDouble (C++ ostream style)', () => {
  it('formats like %g with 6 significant digits', () => {
    expect(formatDouble(0)).toBe('0');
    expect(formatDouble(1)).toBe('1');
    expect(formatDouble(13.75)).toBe('13.75');
    expect(formatDouble(1 / 3)).toBe('0.333333');
    expect(formatDouble(123456789)).toBe('1.23457e+08');
    expect(formatDouble(1e-7)).toBe('1e-07');
    expect(formatDouble(-2.5e-10)).toBe('-2.5e-10');
    expect(formatDouble(999999.5)).toBe('1e+06');
    expect(formatDouble(NaN)).toBe('nan');
    expect(formatDouble(Infinity)).toBe('inf');
    expect(formatDouble(-Infinity)).toBe('-inf');
  });
});
