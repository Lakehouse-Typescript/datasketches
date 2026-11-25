import { describe, expect, it } from 'vitest';
import { formatDouble } from '../../src/common/format';

// expected strings from C printf("%.6g") / ("%.3g") (generated with Python's % operator)
const CASES: [number, string, string][] = [
  [0, '0', '0'],
  [1, '1', '1'],
  [40, '40', '40'],
  [16.40625, '16.4062', '16.4'],
  [12.25, '12.25', '12.2'],
  [12.35, '12.35', '12.3'],
  [0.125, '0.125', '0.125'],
  [1e-5, '1e-05', '1e-05'],
  [0.00015, '0.00015', '0.00015'],
  [0.0001, '0.0001', '0.0001'],
  [123456, '123456', '1.23e+05'],
  [1234567, '1.23457e+06', '1.23e+06'],
  [99999.95, '99999.9', '1e+05'],
  [999999.5, '1e+06', '1e+06'],
  [2.5, '2.5', '2.5'],
  [3.5, '3.5', '3.5'],
  [0.00012345678, '0.000123457', '0.000123'],
  [1e21, '1e+21', '1e+21'],
  [123.456789, '123.457', '123'],
  [33.333333333333336, '33.3333', '33.3'],
  [6.103515625e-5, '6.10352e-05', '6.1e-05'],
  [100, '100', '100'],
  [1 / 3, '0.333333', '0.333'],
];

describe('formatDouble (C++ ostream << double)', () => {
  it('matches printf %g with precision 6 and 3, including round-half-even ties', () => {
    for (const [x, g6, g3] of CASES) {
      expect(formatDouble(x), `${x}`).toBe(g6);
      expect(formatDouble(x, 3), `${x}`).toBe(g3);
      expect(formatDouble(-x, 6)).toBe(x === 0 ? '-0' : '-' + g6);
    }
  });

  it('formats non-finite values like glibc', () => {
    expect(formatDouble(NaN)).toBe('nan');
    expect(formatDouble(Infinity)).toBe('inf');
    expect(formatDouble(-Infinity)).toBe('-inf');
    expect(formatDouble(1e300)).toBe('1e+300');
    expect(formatDouble(5e-324)).toBe('4.94066e-324');
  });
});
