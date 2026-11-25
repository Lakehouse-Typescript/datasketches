import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crLog as correctlyRoundedLog } from '../../src/common/cr-math';

const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/common/log_vectors.json', import.meta.url), 'utf8'),
) as { hardCount: number; vectors: [string, string][] };

const view = new DataView(new ArrayBuffer(8));
function fromHex(h: string): number {
  view.setBigUint64(0, BigInt('0x' + h));
  return view.getFloat64(0);
}

describe('correctlyRoundedLog', () => {
  it('is correctly rounded on every test vector (including glibc and fdlibm hard cases)', () => {
    expect(fixture.vectors.length).toBeGreaterThan(1500);
    expect(fixture.hardCount).toBeGreaterThan(0);
    let mismatches = 0;
    let mathLogMismatches = 0;
    for (const [x, y] of fixture.vectors) {
      const xv = fromHex(x);
      const yv = fromHex(y);
      if (!Object.is(correctlyRoundedLog(xv), yv)) mismatches++;
      if (!Object.is(Math.log(xv), yv)) mathLogMismatches++;
    }
    expect(mismatches).toBe(0);
    // sanity check that the vectors are discriminating: Math.log is not correctly rounded on all
    expect(mathLogMismatches).toBeGreaterThan(0);
  });

  it('follows IEEE-754 for special values', () => {
    expect(correctlyRoundedLog(1)).toBe(0);
    expect(correctlyRoundedLog(0)).toBe(-Infinity);
    expect(correctlyRoundedLog(-0)).toBe(-Infinity);
    expect(correctlyRoundedLog(Infinity)).toBe(Infinity);
    expect(correctlyRoundedLog(-1)).toBeNaN();
    expect(correctlyRoundedLog(NaN)).toBeNaN();
    expect(correctlyRoundedLog(Math.E)).toBe(1);
  });
});
