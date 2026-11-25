/** Default hash seed used by all DataSketches implementations (Java, C++, Python). */
export const DEFAULT_SEED = 9001n;

/**
 * A 64-bit hash seed. Numbers must be safe integers; bigints are interpreted modulo 2^64
 * (so negative Java `long` seeds can be passed as negative bigints).
 */
export type Seed = bigint | number;

let cachedSeed: bigint | number | undefined;
let cachedHiLo: [number, number] = [0, 0];

/** Normalizes a seed to an unsigned 64-bit bigint. */
export function normalizeSeed(seed: Seed): bigint {
  if (typeof seed === 'number') {
    if (!Number.isSafeInteger(seed)) {
      throw new RangeError(`seed must be a safe integer or a bigint, got ${seed}`);
    }
    seed = BigInt(seed);
  } else if (typeof seed !== 'bigint') {
    throw new TypeError('seed must be a number or a bigint');
  }
  return BigInt.asUintN(64, seed);
}

/** Splits a seed into its unsigned 32-bit [hi, lo] halves. */
export function seedToHiLo(seed: Seed): [number, number] {
  if (seed === cachedSeed) return cachedHiLo;
  const s = normalizeSeed(seed);
  const hiLo: [number, number] = [Number(s >> 32n), Number(s & 0xffffffffn)];
  cachedSeed = seed;
  cachedHiLo = hiLo;
  return hiLo;
}
