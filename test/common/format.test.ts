import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatDouble } from '../../src/common/format';

const vectors = JSON.parse(
  readFileSync(new URL('../fixtures/common/format_double.json', import.meta.url), 'utf8'),
) as [string, number, string][];

const view = new DataView(new ArrayBuffer(8));
function fromHex(h: string): number {
  view.setBigUint64(0, BigInt('0x' + h));
  return view.getFloat64(0);
}

describe('formatDouble', () => {
  it('reproduces C++ ostream << double output exactly at every precision', () => {
    expect(vectors.length).toBeGreaterThan(3000);
    const bad: string[] = [];
    for (const [hex, p, expected] of vectors) {
      const got = formatDouble(fromHex(hex), p);
      if (got !== expected && bad.length < 10) bad.push(`${hex} p=${p}: got ${got}, expected ${expected}`);
    }
    expect(bad).toEqual([]);
  });

  it('uses round-half-to-even on exact decimal ties, like glibc', () => {
    expect(formatDouble(1234565)).toBe('1.23456e+06');
    expect(formatDouble(1234575)).toBe('1.23458e+06');
    expect(formatDouble(0.5, 1)).toBe('0.5');
    expect(formatDouble(2.5, 1)).toBe('2');
  });

  it('pads the exact digits when precision exceeds the full representation', () => {
    expect(formatDouble(1, 100)).toBe('1');
  });
});
