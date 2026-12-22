import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crExp, crLog, crPow } from '../../src/common/cr-math';

// rows: [kind, x, y, glibc result, correctly rounded result] as IEEE-754 bit patterns
// (compat/cpp/common_crmath_vectors.cpp, then compat/python/common_crmath_oracle.py)
const rows = JSON.parse(readFileSync(new URL('../fixtures/common/crmath.json', import.meta.url), 'utf8')) as [
  string,
  string,
  string,
  string,
  string,
][];

const view = new DataView(new ArrayBuffer(8));
const fromHex = (s: string): number => {
  view.setBigUint64(0, BigInt('0x' + s));
  return view.getFloat64(0);
};
const same = (a: number, b: number): boolean => Object.is(a, b) || (Number.isNaN(a) && Number.isNaN(b));
const evaluate = (kind: string, x: number, y: number): number =>
  kind === 'exp' ? crExp(x) : kind === 'log' ? crLog(x) : crPow(x, y);

describe('correctly rounded log / exp / pow', () => {
  it('equal the 60-digit reference rounded once, for every vector', () => {
    const bad: string[] = [];
    for (const [kind, xs, ys, , crs] of rows) {
      const x = fromHex(xs);
      const y = fromHex(ys);
      const got = evaluate(kind, x, y);
      if (!same(got, fromHex(crs))) bad.push(`${kind}(${x}, ${y}) = ${got}, expected ${fromHex(crs)}`);
    }
    expect(rows.length).toBeGreaterThan(2000);
    expect(bad).toEqual([]);
  });

  it('agree with glibc (the C++ reference libm) except where glibc is not correctly rounded', () => {
    let disagreements = 0;
    for (const [kind, xs, ys, glibc, crs] of rows) {
      const got = evaluate(kind, fromHex(xs), fromHex(ys));
      if (!same(got, fromHex(glibc))) {
        disagreements++;
        // every disagreement is a case where glibc itself differs from the correctly rounded value
        expect(same(fromHex(glibc), fromHex(crs))).toBe(false);
      }
    }
    expect(disagreements).toBeLessThan(rows.length * 0.005);
  });

  it('handle special values like C99 / glibc', () => {
    expect(crExp(0)).toBe(1);
    expect(crExp(-0)).toBe(1);
    expect(crExp(Infinity)).toBe(Infinity);
    expect(crExp(-Infinity)).toBe(0);
    expect(crExp(NaN)).toBeNaN();
    expect(crExp(710)).toBe(Infinity);
    expect(crExp(-746)).toBe(0);
    expect(crExp(-745.1)).toBe(5e-324);
    expect(crLog(0)).toBe(-Infinity);
    expect(crLog(-1)).toBeNaN();
    expect(crLog(1)).toBe(0);
    expect(crLog(Infinity)).toBe(Infinity);
    expect(crPow(NaN, 0)).toBe(1);
    expect(crPow(1, NaN)).toBe(1);
    expect(crPow(-1, Infinity)).toBe(1);
    expect(crPow(-8, 1 / 3)).toBeNaN();
    expect(crPow(-2, 3)).toBe(-8);
    expect(crPow(-2, 4)).toBe(16);
    expect(crPow(0, -1)).toBe(Infinity);
    expect(crPow(2, 1024)).toBe(Infinity);
    expect(crPow(2, -1074)).toBe(5e-324);
    expect(crPow(2, -1076)).toBe(0);
    expect(crPow(5e-324, 1)).toBe(5e-324);
    expect(crPow(5e-324, 2)).toBe(0);
    expect(crPow(3 * 2 ** -539, 2)).toBe(5e-324);
    expect(crPow(4, 0.5)).toBe(2);
    expect(crPow(10, 22)).toBe(1e22);
  });
});
