/*
 * Row seeds of serialization version 1 of the Count-Min sketch, which depend on the random
 * number generator of the library that wrote the image:
 *
 *  - C++ (datasketches-cpp before version 2, and the Python bindings up to 5.2):
 *    `std::default_random_engine rng(seed)` with `std::uniform_int_distribution<uint64_t>`, plus
 *    the seed. Reproduced here for GNU libstdc++ (Linux builds and the Python wheels), where the
 *    engine is `minstd_rand0`. Other standard libraries (libc++, MSVC) produce other seeds.
 *  - Java (datasketches-java before version 2): `new java.util.Random(seed).nextLong()`.
 *
 * Computed once per sketch with bigint arithmetic.
 */

const MASK64 = 0xffffffffffffffffn;

/**
 * `numHashes` row seeds of a version 1 C++ sketch built with GNU libstdc++:
 * `uniform_int_distribution<uint64_t>(0, UINT64_MAX)(minstd_rand0(seed)) + seed`.
 * @internal
 */
export function libstdcppRowSeeds(seed: bigint, numHashes: number): bigint[] {
  // linear_congruential_engine<uint_fast32_t (64-bit on Linux), 16807, 0, 2147483647>
  const m = 2147483647n;
  let x = seed % m;
  if (x === 0n) x = 1n;
  const next = (): bigint => {
    x = (x * 16807n) % m;
    return x;
  };
  const urngMin = 1n;
  const urngRange = 2147483646n - urngMin; // max() - min()

  // libstdc++ uniform_int_distribution<uint64_t>::operator()(urng, [0, urange])
  const draw = (urange: bigint): bigint => {
    if (urngRange > urange) {
      // downscaling (the generic path: minstd_rand0's range is not 2^32 - 1)
      const uerange = urange + 1n;
      const scaling = urngRange / uerange;
      const past = uerange * scaling;
      let ret: bigint;
      do {
        ret = next() - urngMin;
      } while (ret >= past);
      return ret / scaling;
    }
    if (urngRange < urange) {
      // upscaling, with 64-bit wraparound control
      const uerngRange = urngRange + 1n;
      let tmp: bigint;
      let ret: bigint;
      do {
        tmp = (uerngRange * draw(urange / uerngRange)) & MASK64;
        ret = (tmp + (next() - urngMin)) & MASK64;
      } while (ret > urange || ret < tmp);
      return ret;
    }
    return next() - urngMin;
  };

  const seeds: bigint[] = [];
  for (let i = 0; i < numHashes; i++) seeds.push((draw(MASK64) + seed) & MASK64);
  return seeds;
}

/**
 * `numHashes` row seeds of a version 1 Java sketch: `new java.util.Random(seed).nextLong()`,
 * as unsigned 64-bit values.
 * @internal
 */
export function javaRowSeeds(seed: bigint, numHashes: number): bigint[] {
  const multiplier = 0x5deece66dn;
  const mask48 = (1n << 48n) - 1n;
  let s = (seed ^ multiplier) & mask48;
  const next32 = (): bigint => {
    s = (s * multiplier + 0xbn) & mask48;
    return BigInt.asIntN(32, s >> 16n);
  };
  const seeds: bigint[] = [];
  for (let i = 0; i < numHashes; i++) {
    const hi = next32();
    const lo = next32();
    seeds.push(BigInt.asUintN(64, (hi << 32n) + lo));
  }
  return seeds;
}
