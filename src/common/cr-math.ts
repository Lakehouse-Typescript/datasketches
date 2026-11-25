/*
 * Correctly rounded log, exp and pow.
 *
 * ECMAScript does not specify the accuracy of Math.log / Math.exp / Math.pow, and V8's results
 * differ in the last bit from glibc (and between V8 versions). The C++ reference computes several
 * estimates and bounds with glibc's `std::log`, `std::exp` and `std::pow`, which return the
 * correctly rounded result for practically every input. To reproduce those values bit for bit on
 * every JavaScript engine, these functions evaluate in double-double arithmetic (about 104 bits)
 * and round once, so their results are correctly rounded except in astronomically rare cases
 * where the exact result lies within ~2^-94 (relative) of a rounding midpoint.
 *
 * log(x) = e * ln2 + 2 * atanh(s), x = 2^e * m, m in [sqrt(1/2), sqrt(2)), s = (m - 1) / (m + 1)
 * exp(x) = 2^k * exp(r), r = x - k * ln2, |r| <= ln2 / 2 (Taylor series, 28 terms)
 * pow(x, y) = exp(y * log(x)), with the product carried in double-double
 */

const SPLIT = 134217729; // 2^27 + 1, Dekker splitting constant
// ln 2 as a triple-double (hi + lo + lo2), from an exact 80-digit evaluation
const LN2_HI = 0.6931471805599453;
const LN2_LO = 2.3190468138462996e-17;
const LN2_LO2 = 5.707708438416212e-34;
const INV_LN2 = 1.4426950408889634;
const TWO54 = 18014398509481984;
const LOG_TERMS = 24; // |s| <= 0.1716, s^48 < 2^-122
// 1/n! as double-doubles, n = 0..27, from exact rationals
const INV_FACT: readonly (readonly [number, number])[] = [
  [1.0, 0.0],
  [1.0, 0.0],
  [0.5, 0.0],
  [0.16666666666666666, 9.25185853854297e-18],
  [0.041666666666666664, 2.3129646346357427e-18],
  [0.008333333333333333, 1.1564823173178714e-19],
  [0.001388888888888889, -5.300543954373577e-20],
  [0.0001984126984126984, 1.7209558293420705e-22],
  [2.48015873015873e-5, 2.1511947866775882e-23],
  [2.7557319223985893e-6, -1.858393274046472e-22],
  [2.755731922398589e-7, 2.3767714622250297e-23],
  [2.505210838544172e-8, -1.448814070935912e-24],
  [2.08767569878681e-9, -1.20734505911326e-25],
  [1.6059043836821613e-10, 1.2585294588752098e-26],
  [1.1470745597729725e-11, 2.0655512752830745e-28],
  [7.647163731819816e-13, 7.03872877733453e-30],
  [4.779477332387385e-14, 4.399205485834081e-31],
  [2.8114572543455206e-15, 1.6508842730861433e-31],
  [1.5619206968586225e-16, 1.1910679660273754e-32],
  [8.22063524662433e-18, 2.2141894119604265e-34],
  [4.110317623312165e-19, 1.4412973378659527e-36],
  [1.9572941063391263e-20, -1.3643503830087908e-36],
  [8.896791392450574e-22, -7.911402614872376e-38],
  [3.868170170630684e-23, -8.843177655482344e-40],
  [1.6117375710961184e-24, -3.6846573564509766e-41],
  [6.446950284384474e-26, -1.9330404233703465e-42],
  [2.4795962632247976e-27, -1.2953730964765229e-43],
  [9.183689863795546e-29, 1.4303150396787322e-45],
];
const FACT_HI = new Float64Array(INV_FACT.map((p) => p[0]));
const FACT_LO = new Float64Array(INV_FACT.map((p) => p[1]));
const EXP_TERMS = FACT_HI.length;
/** Above this, exp overflows; below EXP_UNDERFLOW it rounds to zero. */
const EXP_OVERFLOW = 709.79;
const EXP_UNDERFLOW = -745.14;

// double-double result register: a typed array keeps the values unboxed
const R = new Float64Array(2);

function twoSum(a: number, b: number): void {
  const s = a + b;
  const bb = s - a;
  R[1] = a - (s - bb) + (b - bb);
  R[0] = s;
}

function quickTwoSum(a: number, b: number): void {
  const s = a + b;
  R[1] = b - (s - a);
  R[0] = s;
}

function twoProd(a: number, b: number): void {
  const p = a * b;
  let t = SPLIT * a;
  const ah = t - (t - a);
  const al = a - ah;
  t = SPLIT * b;
  const bh = t - (t - b);
  const bl = b - bh;
  R[1] = ah * bh - p + ah * bl + al * bh + al * bl;
  R[0] = p;
}

function ddMul(ah: number, al: number, bh: number, bl: number): void {
  twoProd(ah, bh);
  const ph = R[0]!;
  const pl = R[1]! + (ah * bl + al * bh);
  quickTwoSum(ph, pl);
}

function ddAdd(ah: number, al: number, bh: number, bl: number): void {
  twoSum(ah, bh);
  const sh = R[0]!;
  let sl = R[1]!;
  twoSum(al, bl);
  const th = R[0]!;
  const tl = R[1]!;
  sl += th;
  quickTwoSum(sh, sl);
  const h = R[0]!;
  const l = R[1]! + tl;
  quickTwoSum(h, l);
}

function ddDiv(ah: number, al: number, bh: number, bl: number): void {
  const q1 = ah / bh;
  ddMul(q1, 0, bh, bl);
  ddAdd(ah, al, -R[0]!, -R[1]!);
  const r1h = R[0]!;
  const r1l = R[1]!;
  const q2 = r1h / bh;
  ddMul(q2, 0, bh, bl);
  ddAdd(r1h, r1l, -R[0]!, -R[1]!);
  const q3 = R[0]! / bh;
  quickTwoSum(q1, q2);
  ddAdd(R[0]!, R[1]!, q3, 0);
}

// 1 / (2i + 1) as double-doubles, for the atanh series
const ATANH_HI = new Float64Array(LOG_TERMS);
const ATANH_LO = new Float64Array(LOG_TERMS);
for (let i = 0; i < LOG_TERMS; i++) {
  const d = 2 * i + 1;
  const h = 1 / d;
  twoProd(h, d); // h * d = R[0] + R[1] exactly
  ATANH_HI[i] = h;
  ATANH_LO[i] = (1 - R[0]! - R[1]!) / d;
}

const f64 = new Float64Array(1);
const u32 = new Uint32Array(f64.buffer);
const HI = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1 ? 1 : 0; // index of the high word

/** log(x) as a double-double in R, for finite x > 0. */
function ddLog(x: number): void {
  if (x === 1) {
    R[0] = 0;
    R[1] = 0;
    return;
  }
  f64[0] = x;
  let hiWord = u32[HI]!;
  let e = 0;
  if (hiWord < 0x00100000) {
    f64[0] = x * TWO54; // subnormal: scale into the normal range
    hiWord = u32[HI]!;
    e = -54;
  }
  e += (hiWord >>> 20) - 1023;
  u32[HI] = (hiWord & 0x000fffff) | 0x3ff00000;
  let m = f64[0]!; // in [1, 2)
  if (m > Math.SQRT2) {
    m *= 0.5;
    e += 1;
  }
  const f = m - 1; // exact (Sterbenz)
  twoSum(2, f); // m + 1
  ddDiv(f, 0, R[0]!, R[1]!);
  const sh = R[0]!;
  const sl = R[1]!;
  ddMul(sh, sl, sh, sl);
  const zh = R[0]!;
  const zl = R[1]!;
  let ph = ATANH_HI[LOG_TERMS - 1]!;
  let pl = ATANH_LO[LOG_TERMS - 1]!;
  for (let i = LOG_TERMS - 2; i >= 0; i--) {
    ddMul(ph, pl, zh, zl);
    ddAdd(R[0]!, R[1]!, ATANH_HI[i]!, ATANH_LO[i]!);
    ph = R[0]!;
    pl = R[1]!;
  }
  ddMul(ph, pl, sh, sl);
  const lh = 2 * R[0]!; // exact scaling
  const ll = 2 * R[1]!;
  twoProd(e, LN2_HI);
  const kh = R[0]!;
  const kl = R[1]! + e * LN2_LO;
  ddAdd(kh, kl, lh, ll);
}

/**
 * exp(h + l) for a double-double argument with EXP_UNDERFLOW <= h <= EXP_OVERFLOW, rounded
 * once to a double (including correct rounding of subnormal results).
 */
function ddExpRounded(h: number, l: number): number {
  const k = Math.round(h * INV_LN2);
  // r = (h + l) - k * ln2, in double-double
  twoProd(k, LN2_HI);
  const p = R[0]!;
  const pe = R[1]!;
  let rh = h - p; // exact: h and p agree to within ln2 / 2 (Sterbenz)
  let rl = 0;
  ddAdd(rh, rl, -pe, 0);
  rh = R[0]!;
  rl = R[1]!;
  twoProd(k, LN2_LO);
  ddAdd(rh, rl, -R[0]!, -R[1]!);
  ddAdd(R[0]!, R[1]!, -k * LN2_LO2, l);
  rh = R[0]!;
  rl = R[1]!;
  // exp(r) by Horner's rule
  let sh = FACT_HI[EXP_TERMS - 1]!;
  let sl = FACT_LO[EXP_TERMS - 1]!;
  for (let i = EXP_TERMS - 2; i >= 0; i--) {
    ddMul(sh, sl, rh, rl);
    ddAdd(R[0]!, R[1]!, FACT_HI[i]!, FACT_LO[i]!);
    sh = R[0]!;
    sl = R[1]!;
  }
  // scale by 2^k; sh is already the double nearest to sh + sl
  if (k >= -1021) {
    if (k > 1023) return sh * 2 ** 1023 * 2 ** (k - 1023);
    return sh * 2 ** k;
  }
  // subnormal result: round (sh + sl) * 2^(k + 1074) to an integer, ties to even
  const scale = k + 1074;
  if (scale < -2) return 0; // below half the smallest subnormal
  const th = sh * 2 ** scale;
  const tl = sl * 2 ** scale;
  const n = Math.floor(th);
  const frac = th - n + tl;
  const rounded = frac > 0.5 || (frac === 0.5 && n % 2 === 1) ? n + 1 : n;
  return rounded * 5e-324;
}

/**
 * Natural logarithm, correctly rounded (matches glibc `log`). IEEE-754 special values:
 * log(0) = -Infinity, log(x < 0) = NaN, log(Infinity) = Infinity.
 * @internal
 */
export function crLog(x: number): number {
  if (!(x > 0) || x === Infinity) return Math.log(x);
  ddLog(x);
  return R[0]! + R[1]!;
}

/**
 * Exponential function, correctly rounded (matches glibc `exp`), including subnormal results.
 * @internal
 */
export function crExp(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (x > EXP_OVERFLOW) return Infinity;
  if (x < EXP_UNDERFLOW) return 0;
  if (x === 0) return 1;
  return ddExpRounded(x, 0);
}

/**
 * x raised to the power y, correctly rounded for finite positive results (matches glibc `pow`).
 * Special cases follow C99 / glibc: pow(x, ±0) = 1 and pow(1, y) = 1 for any x, y (even NaN),
 * pow(-1, ±Infinity) = 1, a negative base with a non-integer exponent gives NaN.
 * @internal
 */
export function crPow(x: number, y: number): number {
  if (y === 0 || x === 1) return 1;
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  if (x === -1 && !Number.isFinite(y)) return 1;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x === 0) return Math.pow(x, y);
  let sign = 1;
  if (x < 0) {
    if (!Number.isInteger(y)) return NaN;
    if (Math.abs(y) < 2 ** 53 && Math.abs(y) % 2 === 1) sign = -1;
    x = -x;
  }
  if (y > 0 && y <= MAX_EXACT_BITS && Number.isInteger(y)) {
    const exact = exactIntegerPow(x, y);
    if (exact !== undefined) return sign * exact;
  }
  ddLog(x);
  ddMul(R[0]!, R[1]!, y, 0);
  const th = R[0]!;
  const tl = R[1]!;
  if (th > EXP_OVERFLOW) return sign * Infinity;
  if (th < EXP_UNDERFLOW) return sign * 0;
  return sign * ddExpRounded(th, tl);
}

/**
 * x^n for a positive integer n is a dyadic rational; when it has few enough bits it can be
 * exactly representable or lie exactly on a rounding midpoint (for example 49.5^8 needs 54
 * bits), where an approximation cannot decide the rounding. Such powers are computed exactly
 * with bigints and rounded once (ties to even). Larger results cannot be midpoints.
 */
const MAX_EXACT_BITS = 2200;

/** x^n rounded to nearest-even, for finite x > 0 and integer n >= 1; undefined if too large. */
function exactIntegerPow(x: number, n: number): number | undefined {
  // x = m * 2^e with m odd
  f64[0] = x;
  const hiWord = u32[HI]!;
  const loWord = u32[1 - HI]!;
  const biased = (hiWord >>> 20) & 0x7ff;
  let m = (BigInt(hiWord & 0xfffff) << 32n) | BigInt(loWord);
  let e: number;
  if (biased === 0) {
    e = -1074;
  } else {
    m |= 1n << 52n;
    e = biased - 1075;
  }
  while ((m & 1n) === 0n) {
    m >>= 1n;
    e++;
  }
  const mBits = m.toString(2).length;
  if (mBits * n > MAX_EXACT_BITS) return undefined;
  return roundDyadic(m ** BigInt(n), e * n);
}

/** Rounds the exact value N * 2^E (N > 0) to the nearest double, ties to even. */
function roundDyadic(N: bigint, E: number): number {
  const bits = N.toString(2).length;
  const top = bits - 1 + E; // exponent of the leading bit
  if (top > 1023) return Infinity;
  // significant bits available at this magnitude (fewer for subnormal results)
  const p = top >= -1022 ? 53 : 53 - (-1022 - top);
  if (p <= 0) {
    // below the smallest subnormal: only values above 2^-1075 round up to it
    if (top < -1075) return 0;
    return N === 1n ? 0 : 5e-324; // exactly 2^-1075 is a tie and rounds to even (zero)
  }
  const shift = bits - p;
  let q = N;
  let exp2 = E;
  if (shift > 0) {
    const s = BigInt(shift);
    q = N >> s;
    const rem = N - (q << s);
    const half = 1n << (s - 1n);
    if (rem > half || (rem === half && (q & 1n) === 1n)) q += 1n;
    exp2 = E + shift;
  }
  if (q.toString(2).length - 1 + exp2 > 1023) return Infinity; // rounding carried past the max
  return Number(q) * 2 ** exp2; // exact: the rounded value is representable
}
