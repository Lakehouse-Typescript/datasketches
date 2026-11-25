/*
 * Tests of the ICON estimator and of the confidence bounds of the CPC sketch, ported from
 * datasketches-java IconEstimatorTest.java and CpcSketchTest.checkIconHipUBLBLg15.
 */
import { describe, expect, it } from 'vitest';
import {
  getHipConfidenceLB,
  getHipConfidenceUB,
  getIconConfidenceLB,
  getIconConfidenceUB,
} from '../../src/cpc/cpc-confidence';
import { KXP_BYTE_TABLE } from '../../src/cpc/estimator-data';
import { computeIconEstimate } from '../../src/cpc/icon-estimator';
import { invPow2 } from '../../src/common/bits';

// SLOW EXACT VERSION of the ICON estimator (Java IconEstimatorTest)
function qnj(kf: number, nf: number, col: number): number {
  const tmp1 = -1.0 / (kf * Math.pow(2.0, col));
  const tmp2 = Math.log1p(tmp1);
  return -1.0 * Math.expm1(nf * tmp2);
}

function exactCofN(kf: number, nf: number): number {
  let total = 0.0;
  for (let col = 128; col >= 1; col--) total += qnj(kf, nf, col);
  return kf * total;
}

function exactIconEstimator(lgK: number, c: number): number {
  if (c === 0 || c === 1) return c;
  const kf = 2 ** lgK;
  let nLo = c;
  let nHi = 2.0 * nLo;
  while (exactCofN(kf, nHi) <= c) nHi *= 2.0;
  for (let depth = 0; depth < 100; depth++) {
    const nMid = nLo + 0.5 * (nHi - nLo);
    if ((nHi - nLo) / nMid < 1.0e-15) return nMid;
    const midC = exactCofN(kf, nMid);
    if (midC === c) return nMid;
    if (midC < c) nLo = nMid;
    else nHi = nMid;
  }
  throw new Error('Excessive recursion in binary search');
}

describe('ICON estimator', () => {
  it('approximates the exact ICON estimator (Java quickIconEstimatorTest)', () => {
    for (let lgK = 4; lgK <= 26; lgK++) {
      const k = 2 ** lgK;
      expect(computeIconEstimate(lgK, 0)).toBe(0);
      expect(computeIconEstimate(lgK, 1)).toBe(1);
      for (const c of [2, 5 * k, 6 * k, 60 * k]) {
        const exact = exactIconEstimator(lgK, c);
        const approx = computeIconEstimate(lgK, c);
        const relDiff = Math.abs((approx - exact) / exact);
        expect(relDiff, `lgK=${lgK} c=${c}`).toBeLessThan(Math.max(2e-6, 1.0 / (80 * k)));
      }
    }
  });

  it('is monotone in C', () => {
    for (const lgK of [4, 6, 10, 13, 14]) {
      const k = 2 ** lgK;
      let prev = 0;
      for (let c = 0; c <= 64 * k; c += Math.max(1, k >> 4)) {
        const est = computeIconEstimate(lgK, c);
        expect(est).toBeGreaterThanOrEqual(prev);
        expect(est).toBeGreaterThanOrEqual(c);
        prev = est;
      }
    }
  });

  it('rejects lgK out of range', () => {
    expect(() => computeIconEstimate(3, 10)).toThrow(RangeError);
    expect(() => computeIconEstimate(27, 10)).toThrow(RangeError);
  });
});

describe('CPC confidence bounds', () => {
  it('works for lgK above the measured tables (Java checkIconHipUBLBLg15)', () => {
    expect(getIconConfidenceUB(15, 1, 2)).toBeGreaterThanOrEqual(1);
    expect(getIconConfidenceLB(15, 1, 2)).toBe(1);
    expect(getHipConfidenceUB(15, 1, 1.0, 2)).toBeGreaterThanOrEqual(1);
    expect(getHipConfidenceLB(15, 1, 1.0, 2)).toBe(1);
  });

  it('are zero for an empty sketch and validate kappa', () => {
    expect(getIconConfidenceLB(11, 0, 5)).toBe(0);
    expect(getHipConfidenceUB(11, 0, 0, 5)).toBe(0);
    expect(() => getIconConfidenceLB(11, 10, 0)).toThrow(RangeError);
    expect(() => getIconConfidenceUB(11, 10, 4)).toThrow(RangeError);
    expect(() => getHipConfidenceLB(11, 10, 10, 4)).toThrow(RangeError);
    expect(() => getHipConfidenceUB(11, 10, 10, 0)).toThrow(RangeError);
  });

  it('upper bounds are whole numbers and lower bounds are at least C', () => {
    for (const lgK of [4, 11, 14, 15, 20]) {
      const k = 2 ** lgK;
      for (const c of [1, 7, k, 10 * k]) {
        for (const kappa of [1, 2, 3]) {
          const ub = getIconConfidenceUB(lgK, c, kappa);
          expect(Number.isInteger(ub)).toBe(true);
          expect(getIconConfidenceLB(lgK, c, kappa)).toBeGreaterThanOrEqual(c);
          expect(getHipConfidenceLB(lgK, c, c * 1.5, kappa)).toBeGreaterThanOrEqual(c);
          expect(ub).toBeGreaterThanOrEqual(computeIconEstimate(lgK, c));
        }
      }
    }
  });
});

describe('KXP byte table', () => {
  it('matches its definition (kxp_byte_lookup.hpp)', () => {
    for (let byte = 0; byte < 256; byte++) {
      let sum = 0.0;
      for (let col = 0; col < 8; col++) {
        if (((byte >> col) & 1) === 0) sum += invPow2(col + 1); // note the inverted logic and the +1
      }
      expect(KXP_BYTE_TABLE[byte]).toBe(sum);
    }
  });
});
