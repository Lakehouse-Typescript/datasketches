/*
 * Formatting of doubles like C++ `std::ostream << double` with the default precision of 6
 * (printf "%g"), used by the toString() methods to reproduce the reference summaries exactly.
 * Rounding is done on the exact decimal expansion with round-half-to-even, like glibc.
 */

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
const HI_WORD = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 ? 1 : 0;

/** Exact decimal digits of |x| (x finite, non-zero) and the power of 10 of the first digit. */
function exactDecimal(x: number): { digits: string; exp10: number } {
  f64[0] = x;
  const hi = u32[HI_WORD]!;
  const lo = u32[1 - HI_WORD]!;
  const biased = (hi >>> 20) & 0x7ff;
  let m = (hi & 0xfffff) * 4294967296 + lo;
  let e: number;
  if (biased === 0) {
    e = -1074;
  } else {
    m += 4503599627370496; // 2^52
    e = biased - 1075;
  }
  let digits: string;
  let pointPos: number;
  if (e >= 0) {
    digits = (BigInt(m) << BigInt(e)).toString();
    pointPos = digits.length;
  } else {
    digits = (BigInt(m) * 5n ** BigInt(-e)).toString();
    pointPos = digits.length + e;
  }
  return { digits, exp10: pointPos - 1 };
}

/**
 * Formats a double like C++ iostreams with default flags and the given precision (`%g`).
 * @internal
 */
export function formatDouble(x: number, precision = 6): string {
  if (Number.isNaN(x)) return 'nan';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (x === 0) return Object.is(x, -0) ? '-0' : '0';
  const sign = x < 0 ? '-' : '';
  const p = precision === 0 ? 1 : precision;
  const { digits, exp10 } = exactDecimal(Math.abs(x));
  let exp = exp10;
  let r: string;
  if (digits.length <= p) {
    r = digits.padEnd(p, '0');
  } else {
    r = digits.slice(0, p);
    const next = digits.charCodeAt(p) - 48;
    let roundUp: boolean;
    if (next > 5) roundUp = true;
    else if (next < 5) roundUp = false;
    else {
      let rest = false;
      for (let i = p + 1; i < digits.length; i++) {
        if (digits.charCodeAt(i) !== 48) {
          rest = true;
          break;
        }
      }
      roundUp = rest || (r.charCodeAt(p - 1) - 48) % 2 === 1;
    }
    if (roundUp) {
      const chars = r.split('');
      let i = p - 1;
      while (i >= 0) {
        if (chars[i] === '9') {
          chars[i] = '0';
          i--;
        } else {
          chars[i] = String.fromCharCode(chars[i]!.charCodeAt(0) + 1);
          break;
        }
      }
      if (i < 0) {
        chars.unshift('1');
        chars.pop();
        exp++;
      }
      r = chars.join('');
    }
  }
  if (exp < -4 || exp >= p) {
    const frac = r.slice(1).replace(/0+$/, '');
    const absExp = Math.abs(exp);
    return (
      sign +
      r[0] +
      (frac.length > 0 ? '.' + frac : '') +
      'e' +
      (exp < 0 ? '-' : '+') +
      String(absExp).padStart(2, '0')
    );
  }
  let intPart: string;
  let fracPart: string;
  if (exp >= 0) {
    intPart = r.slice(0, exp + 1);
    fracPart = r.slice(exp + 1);
  } else {
    intPart = '0';
    fracPart = '0'.repeat(-exp - 1) + r;
  }
  fracPart = fracPart.replace(/0+$/, '');
  return sign + intPart + (fracPart.length > 0 ? '.' + fracPart : '');
}
