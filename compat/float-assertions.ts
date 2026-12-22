import { expect } from 'vitest';

const SIGN_BIT = 1n << 63n;
const UINT64_MASK = (1n << 64n) - 1n;
const bitsView = new DataView(new ArrayBuffer(8));
const FLOAT32_SIGN_BIT = 1 << 31;
const FLOAT32_MASK = 0xffffffff;
const float32BitsView = new DataView(new ArrayBuffer(4));

function orderedBits(value: number): bigint {
  bitsView.setFloat64(0, value, false);
  const bits = bitsView.getBigUint64(0, false);
  return (bits & SIGN_BIT) === 0n ? bits | SIGN_BIT : ~bits & UINT64_MASK;
}

function ulpDistance(a: number, b: number): bigint {
  const x = orderedBits(a);
  const y = orderedBits(b);
  return x > y ? x - y : y - x;
}

function float32UlpDistance(a: number, b: number): number {
  float32BitsView.setFloat32(0, a, false);
  const aBits = float32BitsView.getUint32(0, false);
  float32BitsView.setFloat32(0, b, false);
  const bBits = float32BitsView.getUint32(0, false);
  const aOrdered =
    aBits & FLOAT32_SIGN_BIT ? (~aBits & FLOAT32_MASK) >>> 0 : (aBits | FLOAT32_SIGN_BIT) >>> 0;
  const bOrdered =
    bBits & FLOAT32_SIGN_BIT ? (~bBits & FLOAT32_MASK) >>> 0 : (bBits | FLOAT32_SIGN_BIT) >>> 0;
  return Math.abs(aOrdered - bOrdered);
}

/** Compare C++ and TypeScript query values while allowing a few IEEE-754 rounding steps. */
export function expectNumericTreeWithinUlps(
  actual: unknown,
  expected: unknown,
  label: string,
  maxUlps = 4,
): void {
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (Object.is(actual, expected) || (Number.isNaN(actual) && Number.isNaN(expected))) return;
    if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
      expect(actual, label).toBe(expected);
      return;
    }
    const distance = ulpDistance(actual, expected);
    expect(
      distance <= BigInt(maxUlps),
      `${label}: expected ${expected}, received ${actual} (${distance} ULPs apart)`,
    ).toBe(true);
    return;
  }

  if (Array.isArray(actual) && Array.isArray(expected)) {
    expect(actual.length, `${label} length`).toBe(expected.length);
    for (let i = 0; i < actual.length; i++) {
      expectNumericTreeWithinUlps(actual[i], expected[i], `${label}[${i}]`, maxUlps);
    }
    return;
  }

  expect(actual, label).toEqual(expected);
}

/** Compare float-backed query values after rounding each result to IEEE-754 float32. */
export function expectFloat32TreeWithinUlps(
  actual: unknown,
  expected: unknown,
  label: string,
  maxUlps = 1,
): void {
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (Object.is(actual, expected) || (Number.isNaN(actual) && Number.isNaN(expected))) return;
    if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
      expect(actual, label).toBe(expected);
      return;
    }
    const distance = float32UlpDistance(actual, expected);
    expect(
      distance <= maxUlps,
      `${label}: expected ${expected}, received ${actual} (${distance} float32 ULPs apart)`,
    ).toBe(true);
    return;
  }

  if (Array.isArray(actual) && Array.isArray(expected)) {
    expect(actual.length, `${label} length`).toBe(expected.length);
    for (let i = 0; i < actual.length; i++) {
      expectFloat32TreeWithinUlps(actual[i], expected[i], `${label}[${i}]`, maxUlps);
    }
    return;
  }

  expect(actual, label).toEqual(expected);
}
