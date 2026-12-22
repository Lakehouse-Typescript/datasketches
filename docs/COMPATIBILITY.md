# Cross-language compatibility

Apache DataSketches defines one binary format per sketch family, shared by the Java, C++ and
Python libraries. This port reads and writes the same formats, so a sketch built in a browser or
a Node.js service can be merged with sketches built in Spark (Java), Druid, PostgreSQL, BigQuery
or Python, and the other way around.

## How compatibility is verified

The reference implementation is
[datasketches-cpp](https://github.com/apache/datasketches-cpp), used through its official Python
bindings ([`datasketches` on PyPI](https://pypi.org/project/datasketches/)) and, where the bindings
do not expose something, through small C++ programs compiled against its headers.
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

Deterministic sketches (Theta, Tuple, HLL, CPC, Count-Min, Bloom filter, and every sketch in
exact mode) serialize to **byte-identical** output when built from the same input and hashing
implementation as the reference.

Randomized sketches (KLL, Quantiles, REQ, VarOpt, EBPPS, Density) cannot produce the same bytes
as another implementation once a random decision has been made. For those, the guarantee is that
any serialized state reads back identically in both directions, and that accuracy matches the
published error bounds.

## Reference versions

Verified against datasketches-cpp `8d09f34` (master, 5.4 development line), datasketches-java
`9c568c4` (master, 9.2 development line) and the `datasketches` 5.2.0 Python package. Where the
released Python package lags the C++ sources, this library follows the current C++ sources.

## Floating-point functions and engine independence

Several estimates and bounds depend on `exp`, `log` and `pow`. ECMAScript leaves the accuracy of
`Math.exp`, `Math.log` and `Math.pow` unspecified, and they really do differ: V8's `Math.exp` misses
the correctly rounded result in about 5% of cases, and Node 22's `Math.pow` in about 8% (Node 24
changed its implementation). Using them would make results depend on the JavaScript engine and
its version.

This library instead uses correctly rounded implementations (`src/common/cr-math.ts`): double-double
evaluation rounded once, with exact bigint arithmetic for integer powers, whose results can fall
exactly on a rounding midpoint. They agree with an exact reference on every one of 210,000 test
vectors. As a result:

- Every result is bit-identical on every JavaScript engine. CI checks a fingerprint of results from
  all families (`scripts/determinism.mjs`); it is identical on Node.js 18, 20, 22 and 24, Deno and
  Bun (JavaScriptCore).
- Results equal the C++ reference wherever its C library is correctly rounded. glibc 2.43 is not,
  for about 0.04% of `exp`, 0.01% of `log` and 0.15% of `pow` evaluations, and its results also
  depend on the CPU features it detects; other C libraries differ further. In those rare cases a
  C++ value can be 1 ulp from the correctly rounded value computed here. One fixture hits such a
  case and is documented in its test.
- HLL is the exception by design: like the reference, it uses fdlibm's logarithm (Java's
  `StrictMath.log`), which is ported bit for bit.

## Where the references disagree, and reference bugs

The port surfaced a number of places where Java and C++ differ from each other, and a few bugs
in the references. In every case this library reads all images either reference writes; when they
disagree, it follows C++ unless noted.

| Family           | Finding                                                                                                                                                                                                                                                                                             | Behavior here                                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPC              | C++ chooses the compression table for PINNED/SLIDING sketches with 32-bit arithmetic that overflows; Java uses 64-bit. Images differ for lgK >= 21, for lgK 20 above ~4.3M coupons and for lgK 19 beyond ~10^8 items, and C++ cannot serialize some lgK 20 sketches at all.                         | Byte-identical with C++; throws where C++ cannot serialize. Java/C++ divergence documented in `CpcSketch`.                                                                                    |
| Quantiles        | C++ misreads Java "updatable" images whose level bit pattern has gaps (for example n=167, k=16).                                                                                                                                                                                                    | Read as Java writes them.                                                                                                                                                                     |
| Quantiles        | Java rounds natural ranks before ceil/floor: `getQuantile(0.14)` over 1..100 is 15 in C++ and 14 in Java.                                                                                                                                                                                           | Follows C++.                                                                                                                                                                                  |
| KLL, REQ         | Java (and current C++ for KLL) answer queries from a sorted view that includes the exact min and max; the Python 5.2 package does not.                                                                                                                                                              | Follows current C++.                                                                                                                                                                          |
| t-Digest         | Java uses fused multiply-add and never merges into the last centroid; Python 5.2 retains its earlier centroid-merge and float-rank arithmetic; the C++ "last item" check is always true.                                                                                                            | Byte-identical with current C++; Python 5.2 images read and round-trip, with float ranks, CDF and PMF within 1e-6.                                                                            |
| Bloom filter     | C++ `query_and_update` after `update` loses the dirty flag and then writes an image C++ itself refuses to read.                                                                                                                                                                                     | The flag is kept, so the image stays readable everywhere.                                                                                                                                     |
| VarOpt           | C++ and Java can produce an invalid union result from valid inputs (the check compares against a gadget tau that is NaN at that point); the C++ estimation-mode check also throws on ordinary input through rounding; Java `VarOptItemsUnion.getResult()` can corrupt the union via a shallow copy. | Results are always valid and byte-identical with C++/Java wherever theirs are valid.                                                                                                          |
| Density          | The released Python package reads and writes family id 19; current C++ and Java use 23.                                                                                                                                                                                                             | Writes 23, reads both.                                                                                                                                                                        |
| Count-Min        | Current C++ writes serial version 2 (XXH64 hashing); Python 5.2 writes version 1 with libstdc++-derived row seeds; Java's version 1 uses `java.util.Random` seeds.                                                                                                                                  | Writes version 2 by default; reads and writes version 1 with either seed scheme. Python byte checks use integer keys, while string-keyed images are checked for read and query compatibility. |
| Frequent items   | C++ hashes items with `std::hash`, Java with `hashCode`; map order (and so byte order) follows the hash.                                                                                                                                                                                            | Default hashers reproduce libstdc++ `std::hash` (bytes identical to C++/Python on Linux); `FrequentLongsSketch` follows Java.                                                                 |
| Theta            | Current C++ allows lgK down to 4, writes seed hash 0 for empty images and flags single-item images with 0x20; older writers differ.                                                                                                                                                                 | Follows current C++; reads all variants.                                                                                                                                                      |
| Array of doubles | Java never sets the ordered flag on images with at most one entry; C++ does.                                                                                                                                                                                                                        | Follows C++ (one bit differs from Java).                                                                                                                                                      |
| EBPPS            | The scaling parameter is an inverse weight and can exceed 1 for fractional inputs. Java and C++ readers currently limit it to 1.                                                                                                                                                                    | Reads positive finite scaling parameters. For exchange with those readers, scale weights so the maximum is at least 1.                                                                        |

This library is also stricter than the references when reading: an image whose fields
contradict each other (for example a CPC coupon count that disagrees with the decoded data, HLL
registers that disagree with the stored sums, or a KLL `n` that disagrees with its levels) is
rejected with `SketchFormatError` instead of being accepted and failing later. A seeded fuzz
suite (`test/robustness`) checks every deserializer against this contract.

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

Stream lengths and weights are JavaScript numbers, exact up to 2^53 (about 9 × 10^15). Serialized
sketches whose counts exceed that are rejected with a `SketchFormatError` instead of being read
with lost precision.

Weighted updates and merges check that integer totals remain safe integers and floating-point totals
remain finite. An overflowing operation throws `RangeError` before changing the sketch. EBPPS also
requires its inverse-weight scaling parameter to be finite.
