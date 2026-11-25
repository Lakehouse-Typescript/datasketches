/*
 * Correctly rounded natural logarithm.
 *
 * The C++ t-Digest calls `std::log`, which in glibc (2.28+) returns the correctly rounded
 * result for practically every input, whereas V8's `Math.log` (an fdlibm port) is off by one
 * ulp for roughly 1% of inputs. The t-Digest compression decisions depend on log(n / 2k), so to
 * reproduce the C++ results bit for bit this module evaluates the logarithm in double-double
 * arithmetic (about 104 bits) and rounds once.
 *
 * log(x) = e * ln2 + 2 * atanh(s), with x = 2^e * m, m in [sqrt(1/2), sqrt(2)), s = (m - 1) / (m + 1).
 */

const SPLIT = 134217729; // 2^27 + 1, Dekker splitting constant
const LN2_HI = 0.6931471805599453; // ln 2 rounded to double
const LN2_LO = 2.3190468138462996e-17; // ln 2 - LN2_HI
const TWO54 = 18014398509481984;
const NUM_TERMS = 24; // |s| <= 0.1716, s^48 < 2^-122

// double-double result registers (avoids allocating in the arithmetic helpers)
let rh = 0;
let rl = 0;

function twoSum(a: number, b: number): void {
  const s = a + b;
  const bb = s - a;
  rl = a - (s - bb) + (b - bb);
  rh = s;
}

function quickTwoSum(a: number, b: number): void {
  const s = a + b;
  rl = b - (s - a);
  rh = s;
}

function twoProd(a: number, b: number): void {
  const p = a * b;
  let t = SPLIT * a;
  const ah = t - (t - a);
  const al = a - ah;
  t = SPLIT * b;
  const bh = t - (t - b);
  const bl = b - bh;
  rl = ah * bh - p + ah * bl + al * bh + al * bl;
  rh = p;
}

function ddMul(ah: number, al: number, bh: number, bl: number): void {
  twoProd(ah, bh);
  const ph = rh;
  const pl = rl + (ah * bl + al * bh);
  quickTwoSum(ph, pl);
}

function ddAdd(ah: number, al: number, bh: number, bl: number): void {
  twoSum(ah, bh);
  const sh = rh;
  let sl = rl;
  twoSum(al, bl);
  const th = rh;
  const tl = rl;
  sl += th;
  quickTwoSum(sh, sl);
  const h = rh;
  const l = rl + tl;
  quickTwoSum(h, l);
}

function ddDiv(ah: number, al: number, bh: number, bl: number): void {
  const q1 = ah / bh;
  ddMul(q1, 0, bh, bl);
  ddAdd(ah, al, -rh, -rl);
  const r1h = rh;
  const r1l = rl;
  const q2 = r1h / bh;
  ddMul(q2, 0, bh, bl);
  ddAdd(r1h, r1l, -rh, -rl);
  const q3 = rh / bh;
  quickTwoSum(q1, q2);
  ddAdd(rh, rl, q3, 0);
}

// 1 / (2i + 1) as double-double
const COEF_HI = new Float64Array(NUM_TERMS);
const COEF_LO = new Float64Array(NUM_TERMS);
for (let i = 0; i < NUM_TERMS; i++) {
  const d = 2 * i + 1;
  const h = 1 / d;
  twoProd(h, d); // h * d = rh + rl exactly
  COEF_HI[i] = h;
  COEF_LO[i] = (1 - rh - rl) / d;
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);

/**
 * Natural logarithm rounded to nearest (matches glibc `log`, unlike `Math.log` which may be off
 * by one ulp). Special values follow IEEE-754: log(0) = -Infinity, log(x < 0) = NaN.
 * @internal
 */
export function correctlyRoundedLog(x: number): number {
  if (!(x > 0) || x === Infinity) return Math.log(x);
  if (x === 1) return 0;
  f64[0] = x;
  let hiWord = u32[1]!;
  let e = 0;
  if (hiWord < 0x00100000) {
    // subnormal: scale into the normal range
    f64[0] = x * TWO54;
    hiWord = u32[1]!;
    e = -54;
  }
  e += (hiWord >>> 20) - 1023;
  u32[1] = (hiWord & 0x000fffff) | 0x3ff00000;
  let m = f64[0]!; // in [1, 2)
  if (m > Math.SQRT2) {
    m *= 0.5;
    e += 1;
  }
  const f = m - 1; // exact (Sterbenz)
  twoSum(2, f); // 2 + f = m + 1
  ddDiv(f, 0, rh, rl);
  const sh = rh;
  const sl = rl;
  ddMul(sh, sl, sh, sl);
  const zh = rh;
  const zl = rl;
  let ph = COEF_HI[NUM_TERMS - 1]!;
  let pl = COEF_LO[NUM_TERMS - 1]!;
  for (let i = NUM_TERMS - 2; i >= 0; i--) {
    ddMul(ph, pl, zh, zl);
    ddAdd(rh, rl, COEF_HI[i]!, COEF_LO[i]!);
    ph = rh;
    pl = rl;
  }
  ddMul(ph, pl, sh, sl);
  const lh = 2 * rh; // exact scaling
  const ll = 2 * rl;
  twoProd(e, LN2_HI);
  const kh = rh;
  const kl = rl + e * LN2_LO;
  ddAdd(kh, kl, lh, ll);
  return rh + rl;
}
