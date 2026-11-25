/*
 * Pluggable random number source.
 *
 * Randomized sketches (KLL, Quantiles, REQ, VarOpt, EBPPS, Density, ...) accept an optional
 * `random` option. The default draws from Math.random. For reproducible results pass a
 * seeded generator such as `new SplitMix64Random(42)` / `new Xoshiro128Random(42)`.
 */

/** Source of uniformly distributed random numbers. */
export interface RandomSource {
  /** Uniform double in [0, 1). */
  nextDouble(): number;
}

/** Uses Math.random(). */
export class MathRandom implements RandomSource {
  /** Uniform double in [0, 1) from `Math.random()`. */
  nextDouble(): number {
    return Math.random();
  }
}

/** Shared default instance backed by Math.random(). */
export const defaultRandom: RandomSource = new MathRandom();

/**
 * Fast, seedable xoshiro128** generator (32-bit state words).
 * Not cryptographically secure.
 */
export class Xoshiro128Random implements RandomSource {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  /** @param seed 32-bit seed; generators with equal seeds produce equal sequences */
  constructor(seed: number = Date.now()) {
    // seed the state with splitmix32
    let x = seed >>> 0;
    const next = (): number => {
      x = (x + 0x9e3779b9) >>> 0;
      let z = x;
      z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
      z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
      return (z ^ (z >>> 16)) >>> 0;
    };
    this.s0 = next();
    this.s1 = next();
    this.s2 = next();
    this.s3 = next();
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  /** Next unsigned 32-bit integer. */
  nextUint32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = this.s1 << 9;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Uniform double in [0, 1) with 53 random bits. */
  nextDouble(): number {
    // 53 random bits
    const hi = this.nextUint32() >>> 5; // 27 bits
    const lo = this.nextUint32() >>> 6; // 26 bits
    return (hi * 67108864 + lo) / 9007199254740992;
  }
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}

/** Returns a uniformly random integer in [0, n). */
export function randomInt(random: RandomSource, n: number): number {
  const v = Math.floor(random.nextDouble() * n);
  // r * n can round up to n when r is the largest double below 1 and n is large
  return v < n ? v : n - 1;
}

/** Returns a random bit (0 or 1). */
export function randomBit(random: RandomSource): number {
  return random.nextDouble() < 0.5 ? 0 : 1;
}

/** Uniform double in the open interval (0, 1), never returning 0. */
export function randomDoubleExclusiveZero(random: RandomSource): number {
  let r: number;
  do {
    r = random.nextDouble();
  } while (r === 0);
  return r;
}
