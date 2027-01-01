# Cross-language compatibility

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[How compatibility is verified](#how-compatibility-is-verified) · [Reference versions](#reference-versions) · [Floating-point functions and engine independence](#floating-point-functions-and-engine-independence) · [Choosing cross-language formats](#choosing-cross-language-formats) · [Running the compatibility suite](#running-the-compatibility-suite) · [Input hashing rules](#input-hashing-rules) · [Numeric limits](#numeric-limits)

Apache DataSketches defines one binary format per sketch family, shared by the Java, C++ and
Python libraries. This port reads and writes the same formats, so a sketch built in a browser or
a Node.js service can be merged with sketches built in Spark (Java), Druid, PostgreSQL, BigQuery
or Python, and the other way around.

## How compatibility is verified

The reference implementation is
[datasketches-cpp](https://github.com/apache/datasketches-cpp), used through its official Python
bindings ([`datasketches` on PyPI](https://pypi.org/project/datasketches/)) and through small C++
programs compiled against its headers for operations available directly in C++.
The compatibility workflow runs this suite on demand.

Verification happens at three levels:

1. **Hashing.** MurmurHash3_x64_128 is compared with the C++ implementation on every input
   length from 0 to 70 bytes and several seeds, including negative and 64-bit seeds. The fdlibm
   logarithm used by HLL is compared bit for bit (as raw IEEE-754 patterns) on more than 4,000
   inputs across the whole double range.
2. **Reference to TypeScript** (`test/fixtures/**`, run by `npm test`). Sketches serialized by the
   references, including historical formats written by older Java versions, are deserialized here.
   Their estimates, bounds, ranks, quantiles and contents are checked against the matching
   reference behavior, with numerical differences documented below.
3. **TypeScript to reference** (`compat/**`, run by `npm run test:compat`). Serialized state and
   discrete values stay exact; C++ double query results allow at most four ULPs, and float-backed
   results are compared at float32 precision across compiler builds. Python 5.2 checks that
   TypeScript images read and round-trip;
   its t-Digest merge and quantile arithmetic are version-specific. The `apache-5.2` interpolation
   option reproduces Python 5.2 quantiles, and float queries use a 1e-6 tolerance.

`getQuantile(rank)` follows current C++ interpolation. Use
`getQuantile(rank, { interpolation: 'apache-5.2' })` to reproduce values from the 5.2 bindings.
The current interpolation keeps estimates within the observed range, while 5.2 values can extend
beyond it.

For `getRank`, `getCDF` and `getPMF`, a value shared by several centroids ranks halfway through
their combined weight. This follows datasketches-cpp `eb2a7a5` and datasketches-java `de7bf52`.
Float queries round the input to single precision and interpolate in double precision.
Pass `{ interpolation: 'apache-5.2' }` as the second argument to reproduce the earlier midpoint
calculation and single-precision differences. Neither mode changes the serialized format.

Deterministic sketches (Theta, Tuple, HLL, CPC, Count-Min, Bloom filter, and every sketch in
exact mode) serialize to **byte-identical** output when built from the same input and hashing
implementation as the reference.

Randomized sketches (KLL, Quantiles, REQ, VarOpt, EBPPS, Density) make independent sampling
decisions, so serialized bytes can vary between runs. Both implementations read a given
serialized state identically, and accuracy follows the published error bounds.

Density compaction balances the two groups when kernel scores tie. C++ discards ties, which can
discard every point if all pairwise similarities are zero. The serialized format is unchanged.

Count-Min bounds follow datasketches-cpp `eb2a7a5` for both serialization versions. For nonnegative
net frequencies, the estimate is the upper bound. The lower bound subtracts the collision error
and stops at zero. Integer sketches truncate the error before subtraction. Python 5.2 used the
estimate as the lower bound and added the error for the upper bound. Estimates and bytes are unchanged.

## Reference versions

Verified against datasketches-cpp `8d09f34` (master, 5.4 development line), datasketches-java
`9c568c4` (master, 9.2 development line) and the `datasketches` 5.2.0 Python package. Where the
released Python package lags the C++ sources, this library follows the current C++ sources.

## Floating-point functions and engine independence

Several estimates and bounds depend on `exp`, `log` and `pow`. ECMAScript allows accuracy to
vary by engine. In the reference comparisons, V8’s `Math.exp` differed from correct rounding
in about 5% of cases, and Node 22’s `Math.pow` in about 8%. Node 24 changed its implementation.

For reproducible results, [the math routines](../src/common/cr-math.ts) use double-double evaluation
with a single rounding step. Exact bigint arithmetic handles integer powers, including rounding
midpoints. The results match an exact reference on all 210,000 test vectors.

- Every result is bit-identical on every JavaScript engine. CI checks a fingerprint of results from
  all families (`scripts/determinism.mjs`); it is identical on Node.js 18, 20, 22 and 24, Deno and
  Bun (JavaScriptCore).
- Results match correctly rounded C++ evaluations. On glibc 2.43, rounding differences occur
  in about 0.04% of `exp`, 0.01% of `log` and 0.15% of `pow` evaluations. CPU features and the C
  library also influence rounding. One fixture documents a 1 ULP difference between C++ and the
  correctly rounded result here.
- HLL is the exception by design: like the reference, it uses fdlibm's logarithm (Java's
  `StrictMath.log`), which is ported bit for bit.

## Choosing cross-language formats

This library reads images from both Java and C++. The table shows which conventions each
family follows when the references differ. C++ is the default.

| Family           | Finding                                                                                                                                                                                                              | Behavior here                                                                                                                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPC              | C++ uses 32-bit arithmetic for the PINNED/SLIDING compression table. Java uses 64-bit arithmetic. Overflow changes the image at lgK >= 21, at lgK 20 above about 4.3M coupons and at lgK 19 beyond about 10^8 items. | Matches C++ bytes and signals the same serialization errors for some lgK 20 sketches. See `CpcSketch` for details.                                                                            |
| Quantiles        | Java “updatable” images can have gaps in their level bit pattern (n=167, k=16). The C++ reader interprets those levels differently.                                                                                  | Reads the original Java level layout.                                                                                                                                                         |
| Quantiles        | Java rounds natural ranks before ceil/floor: `getQuantile(0.14)` over 1..100 is 15 in C++ and 14 in Java.                                                                                                            | Follows C++.                                                                                                                                                                                  |
| Quantile views   | KLL, REQ and classic Quantiles include the exact minimum and maximum in Java and current C++. Python 5.2 uses only retained items, which can omit either endpoint after compaction.                                  | Follows current C++.                                                                                                                                                                          |
| t-Digest         | Java uses fused multiply-add and keeps the last centroid separate. Python 5.2 uses its earlier centroid merge and float ranks. The C++ last-item check always evaluates to true.                                     | Matches current C++ bytes. Python 5.2 images round-trip with float ranks, CDF and PMF within 1e-6.                                                                                            |
| Bloom filter     | In C++, calling `query_and_update` after `update` clears the dirty flag and can produce an image that the C++ reader rejects.                                                                                        | Preserves the flag for a portable, readable image.                                                                                                                                            |
| VarOpt           | Reference results can vary with a NaN gadget tau in the union check, C++ rounding in estimation mode and shared state in the shallow copy returned by Java’s `VarOptItemsUnion.getResult()`.                         | Preserves a valid union and matches the bytes of valid C++ and Java results.                                                                                                                  |
| Density          | The released Python package reads and writes family id 19; current C++ and Java use 23.                                                                                                                              | Writes 23, reads both.                                                                                                                                                                        |
| Count-Min        | Current C++ writes serial version 2 (XXH64 hashing); Python 5.2 writes version 1 with libstdc++-derived row seeds; Java's version 1 uses `java.util.Random` seeds.                                                   | Writes version 2 by default; reads and writes version 1 with either seed scheme. Python byte checks use integer keys, while string-keyed images are checked for read and query compatibility. |
| Frequent items   | C++ hashes items with `std::hash`, Java with `hashCode`; map order (and so byte order) follows the hash.                                                                                                             | Default hashers reproduce libstdc++ `std::hash` (bytes identical to C++/Python on Linux); `FrequentLongsSketch` follows Java.                                                                 |
| Theta            | Current C++ allows lgK down to 4, writes seed hash 0 for empty images and flags single-item images with 0x20; older writers differ.                                                                                  | Follows current C++; reads all variants.                                                                                                                                                      |
| Array of doubles | For zero or one entry, Java clears the ordered flag and C++ sets it.                                                                                                                                                 | Matches C++ with a one-bit difference from Java.                                                                                                                                              |
| EBPPS            | The scaling parameter is an inverse weight and can exceed 1 for fractional inputs. Java and C++ readers currently limit it to 1.                                                                                     | Reads positive finite scaling parameters. For exchange with those readers, scale weights so the maximum is at least 1.                                                                        |

Readers check that the decoded data matches the header. Examples include CPC coupon counts,
HLL register sums and KLL level totals. A mismatch raises `SketchFormatError` during deserialization.
A seeded fuzz suite (`test/robustness`) checks each reader against this contract.

## Running the compatibility suite

```bash
npm run compat:setup   # creates .venv with the reference implementation
npm run test:compat
```

Tests that need the C++ headers look for a checkout of datasketches-cpp in the `DATASKETCHES_CPP`
environment variable; tests that need Java look for the datasketches-java jar in
`DATASKETCHES_JAVA_JAR` (build one with `compat/build-java-jar.sh`). Missing references are skipped.

## Input hashing rules

To get the same estimate from the same data in every language, values must be presented to the
hash function as the same bytes. The rules:

| TypeScript input                                | Hashed as                      | Java / C++ equivalent                            |
| ----------------------------------------------- | ------------------------------ | ------------------------------------------------ |
| integer `number` (`Number.isInteger`), `bigint` | 8-byte little-endian int64     | `update(long)` / `update(int64_t)`               |
| non-integer `number`, `NaN`, `±Infinity`        | canonical IEEE-754 double      | `update(double)`                                 |
| `string`                                        | UTF-8 bytes (empty is ignored) | `update(String)` / `update(std::string)`         |
| `Uint8Array` / any `ArrayBufferView`            | raw bytes (empty is ignored)   | `update(byte[])` / `update(const void*, size_t)` |

In JavaScript `2.0 === 2`, so an integral double is hashed as an integer. When the other side of
the pipeline calls `update(double)` with integral values, use `updateDouble(x)`, which always
hashes the canonical double.

## Numeric limits

The maximum safe integer stream length is 2^53 - 1 (about 9 × 10^15). Density and classic
Quantiles sketches reject updates and merges that would exceed this limit with a `RangeError`
before changing the sketch. Reading a serialized stream length above the limit raises
`SketchFormatError`.

Weighted updates and merges check that integer totals remain safe integers and floating-point totals
remain finite. An overflowing operation throws `RangeError` before changing the sketch. EBPPS also
requires its inverse-weight scaling parameter to be finite.

`TDigestFloat` stores each centroid weight in 32 bits. A merged digest can represent more than
4,294,967,295 values by keeping centroids separate when their combined weight would exceed that
limit. This can increase the serialized size. The default quantile calculation uses the full
sum of adjacent weights. Only `interpolation: 'apache-5.2'` reproduces the older 32-bit wraparound.
