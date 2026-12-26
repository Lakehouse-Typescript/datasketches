# datasketches

A TypeScript implementation of [Apache DataSketches](https://datasketches.apache.org/)
algorithms for distinct counts, quantiles, frequent items, membership, and
sampling. Sketches summarize input streams using bounded memory and provide
documented error estimates for approximate results.

[Quick start](#quick-start) · [Documentation index](index.md) · [Development](#development) · [License](#license)

**Serialized sketches are compatible with the Java, C++, and Python libraries.**
Sketches can be exchanged between browser and Node.js applications and systems
that use the reference implementations. Compatibility is checked byte for byte
against reference fixtures (see [Compatibility](#compatibility)).

- Every sketch family of the reference C++ library, plus Java's Reservoir sampling and LongsSketch
- Zero runtime dependencies and no Node-specific APIs (enforced by lint); the built package is
  tested on Node.js 18, 20, 22 and 24, Deno 2, Bun 1 and Chromium
  (`scripts/browser-smoke.html`)
- ESM and CommonJS builds with full type definitions
- Bit-identical results on every JavaScript engine: no engine-dependent math (correctly rounded
  `exp`, `log` and `pow`), checked in CI with a fingerprint over all families
- More than 2,000 tests, checked against thousands of fixtures produced by the reference
  implementations

## Install

```bash
npm install datasketches
```

Import from the package root or from a family subpath such as `datasketches/hll`,
`datasketches/kll` or `datasketches/theta`. Bundlers drop every family you
don't use: an application importing only `KllDoublesSketch` bundles about 25 KB minified (8 KB
gzipped), and one importing only `BloomFilter` about 17 KB.

## Quick start

```ts
import { HllSketch } from 'datasketches';

const sketch = new HllSketch({ lgConfigK: 12 });
for (let i = 0; i < 1_000_000; i++) sketch.update(`user-${i}`);

sketch.getEstimate(); // ~1,000,000 (±1.6% at 1 std dev)
const bytes = sketch.serializeCompact(); // ~2 KB, readable by Java, C++ and Python
const copy = HllSketch.deserialize(bytes);
```

## Sketch families

| Question                         | Sketch                       | Classes                                                                                                                                    |
| -------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| How many distinct items?         | HyperLogLog                  | `HllSketch`, `HllUnion`                                                                                                                    |
|                                  | CPC (most compact)           | `CpcSketch`, `CpcUnion`                                                                                                                    |
| Distinct counts with set algebra | Theta                        | `UpdateThetaSketch`, `CompactThetaSketch`, `ThetaUnion`, `ThetaIntersection`, `ThetaANotB`, `ThetaJaccardSimilarity`                       |
| Distinct counts with aggregates  | Tuple                        | `UpdateTupleSketch`, `CompactTupleSketch`, `TupleUnion`, `TupleIntersection`, `TupleANotB`, `ArrayOfDoubles*`, `ArrayOfStringsTupleSketch` |
| Quantiles, ranks, histograms     | KLL                          | `KllDoublesSketch`, `KllFloatsSketch`, `KllIntsSketch`, `KllSketch<T>`                                                                     |
|                                  | Classic quantiles            | `QuantilesDoublesSketch`, `QuantilesFloatsSketch`, `QuantilesIntsSketch`, `QuantilesSketch<T>`                                             |
|                                  | REQ (relative error at tail) | `ReqFloatsSketch`, `ReqIntsSketch`, `ReqSketch<T>`                                                                                         |
|                                  | t-Digest                     | `TDigestDouble`, `TDigestFloat`                                                                                                            |
| Which items are most frequent?   | Frequent items               | `FrequentItemsSketch<T>`, `FrequentLongsSketch`                                                                                            |
| How often did this item occur?   | Count-Min                    | `CountMinSketch`                                                                                                                           |
| Have I seen this item?           | Bloom filter                 | `BloomFilter`                                                                                                                              |
| Representative weighted sample   | VarOpt, EBPPS, Reservoir     | `VarOptSketch`, `VarOptUnion`, `EbppsSketch`, `ReservoirItemsSketch`, `ReservoirLongsSketch`, unions                                       |
| Probability density              | Density (kernel coresets)    | `DensitySketch`, `DensityFloatSketch`                                                                                                      |

All sketches serialize with `serialize()` (HLL: `serializeCompact()` / `serializeUpdatable()`) to a
`Uint8Array` and deserialize with the static `deserialize(bytes, ...)`. Malformed input throws
`SketchFormatError`.

## Examples

### Theta: distinct counts with set operations

```ts
import {
  CompactThetaSketch,
  ThetaANotB,
  ThetaIntersection,
  ThetaJaccardSimilarity,
  ThetaUnion,
  UpdateThetaSketch,
} from 'datasketches';

const a = new UpdateThetaSketch({ lgK: 12 });
const b = new UpdateThetaSketch({ lgK: 12 });
for (let i = 0; i < 100_000; i++) a.update(i);
for (let i = 50_000; i < 150_000; i++) b.update(i);

const union = new ThetaUnion({ lgK: 12 });
union.update(a);
union.update(b);
const all = union.getResult(); // ~150,000

const intersection = new ThetaIntersection();
intersection.update(a);
intersection.update(b);
const both = intersection.getResult(); // ~50,000

const onlyA = new ThetaANotB().compute(a, b); // ~50,000
const [lower, jaccard, upper] = ThetaJaccardSimilarity.jaccard(a, b); // ~0.33

all.getLowerBound(2); // 95% confidence interval: getLowerBound(2) .. getUpperBound(2)
const bytes = all.serialize(); // or all.serializeCompressed()
const restored = CompactThetaSketch.deserialize(bytes);
```

### HLL and CPC: distinct counting

```ts
import { CpcSketch, CpcUnion, HllSketch, HllUnion, TgtHllType } from 'datasketches';

const s1 = new HllSketch({ lgConfigK: 12, tgtHllType: TgtHllType.HLL_4 });
const s2 = new HllSketch({ lgConfigK: 14, tgtHllType: TgtHllType.HLL_8 });
for (let i = 0; i < 50_000; i++) s1.update(i);
for (let i = 25_000; i < 75_000; i++) s2.update(i);
const union = new HllUnion({ lgMaxK: 12 });
union.update(s1);
union.update(s2);
union.getResult(TgtHllType.HLL_4).getEstimate(); // ~75,000

const cpc = new CpcSketch({ lgK: 11 }); // ~40% smaller than HLL for the same accuracy
for (let i = 0; i < 10_000; i++) cpc.update(i);
const cpcUnion = new CpcUnion({ lgK: 11 });
cpcUnion.update(cpc);
cpcUnion.getResult().getEstimate(); // ~10,000
```

### KLL: quantiles of numbers and of any comparable type

```ts
import { KllDoublesSketch, KllSketch, StringSerDe, stringComparator } from 'datasketches';

const latencies = new KllDoublesSketch({ k: 200 });
for (let i = 1; i <= 100_000; i++) latencies.update(i / 1000);
latencies.getQuantile(0.99); // ~99
latencies.getRank(50); // ~0.5
const [p50, p90] = latencies.getQuantiles([0.5, 0.9]);
latencies.getPMF([25, 50, 75]); // 4 buckets, each ~0.25
const restored = KllDoublesSketch.deserialize(latencies.serialize());

const words = new KllSketch<string>({ k: 200, comparator: stringComparator });
for (const w of ['pear', 'apple', 'fig', 'kiwi', 'plum']) words.update(w);
words.getQuantile(0.5); // 'kiwi'
const bytes = words.serialize(new StringSerDe());
const copy = KllSketch.deserialize(bytes, { serde: new StringSerDe(), comparator: stringComparator });
```

Queries are inclusive by default; pass `false` as the last argument for exclusive ranks.
`QuantilesDoublesSketch`, `ReqFloatsSketch` and `TDigestDouble` share the same query API:

```ts
import { QuantilesDoublesSketch, ReqFloatsSketch, TDigestDouble } from 'datasketches';

const classic = new QuantilesDoublesSketch({ k: 128 });
const req = new ReqFloatsSketch({ k: 12 }); // high-rank accuracy by default
const digest = new TDigestDouble({ k: 100 });
for (let i = 0; i < 100_000; i++) {
  const x = Math.sqrt(i);
  classic.update(x);
  req.update(x);
  digest.update(x);
}
req.getQuantile(0.999);
req.getRankUpperBound(0.999, 2);
digest.getQuantile(0.99);
digest.getQuantile(0.99, { interpolation: 'apache-5.2' });
```

Use `apache-5.2` interpolation to reproduce quantile queries from Apache
DataSketches C++ 5.2 on the same centroids. The default uses the current
interpolation for range-bounded results. Sketch construction and merging use
the current algorithm.

## Use percentiles near alert thresholds

KLL's error guarantee is expressed in normalized rank while values stay in
their original units. A small rank error can cover a wide value range when the
tail distribution has a gap. Use a percentile such as p99 to track trends, and
maintain an exact rolling count of observations above the alert threshold for
the alert decision.
Read the configured KLL rank error with `getNormalizedRankError(false)` when
choosing an alert margin:

```ts
const p99 = latencies.getQuantile(0.99);
const rankError = latencies.getNormalizedRankError(false);
console.log({ p99, rankError });
```

The [KLL accuracy guide](https://datasketches.apache.org/docs/KLL/KLLAccuracyAndSize.html)
explains how rank bounds relate to quantile values.

### Frequent items, Count-Min and Bloom filter

```ts
import {
  BloomFilter,
  CountMinSketch,
  FrequentItemsErrorType,
  FrequentItemsSketch,
  StringSerDe,
} from 'datasketches';

const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 6 });
const words = 'the quick brown fox jumps over the lazy dog the end'.split(' ');
for (let i = 0; i < 1000; i++) for (const w of words) sketch.update(w);
sketch.getFrequentItems(FrequentItemsErrorType.NO_FALSE_POSITIVES);
// [{ item: 'the', estimate: 3000, lowerBound: 3000, upperBound: 3000 }, ...]
const copy = FrequentItemsSketch.deserialize(sketch.serialize(new StringSerDe()), {
  serde: new StringSerDe(),
});

const cms = new CountMinSketch({
  numHashes: CountMinSketch.suggestNumHashes(0.95),
  numBuckets: CountMinSketch.suggestNumBuckets(0.01),
});
for (let i = 0; i < 10_000; i++) cms.update(i % 100, 2);
cms.getEstimate(7); // >= 200, and <= 200 + 1% of the total weight with 95% confidence

const bloom = BloomFilter.createByAccuracy(100_000, 0.01);
bloom.update('item-1');
bloom.query('item-1'); // true
bloom.query('item-2'); // false (with probability ~99%)
```

### Tuple: distinct counts with per-key aggregates

```ts
import {
  AccumulatorPolicy,
  CompactTupleSketch,
  Int32SerDe,
  TupleUnion,
  UpdateTupleSketch,
} from 'datasketches';

// count distinct users and their total spend, then merge across shards
const shard1 = new UpdateTupleSketch<number, number>({ lgK: 12, policy: new AccumulatorPolicy() });
const shard2 = new UpdateTupleSketch<number, number>({ lgK: 12, policy: new AccumulatorPolicy() });
shard1.update('item-1', 10);
shard1.update('item-2', 5);
shard2.update('item-1', 7);
const union = new TupleUnion<number>({ lgK: 12, policy: new AccumulatorPolicy() });
union.update(shard1);
union.update(shard2);
const result = union.getResult(); // estimate 2, summaries sum to 22
for (const { summary } of result) console.log(summary);
const bytes = result.serialize(new Int32SerDe());
const restored = CompactTupleSketch.deserialize(bytes, { serde: new Int32SerDe() });
```

Java's `DoubleSummary` / `IntegerSummary` (sum, min, max, always-one modes) and the
`ArrayOfDoubles*` and array-of-strings sketches are available too, binary compatible with both
Java and C++.

### Sampling and density

```ts
import { DensitySketch, ReservoirItemsSketch, VarOptSketch, Xoshiro128Random } from 'datasketches';

const random = new Xoshiro128Random(42); // optional: seeded for reproducibility
const varopt = new VarOptSketch<string>({ k: 64, random });
for (let i = 0; i < 10_000; i++) varopt.update(`order-${i}`, 1 + (i % 10));
const est = varopt.estimateSubsetSum((item) => item.endsWith('7'));
// { estimate, lowerBound, upperBound, totalSketchWeight: 55000 }

const reservoir = new ReservoirItemsSketch<number>({ k: 10, random });
for (let i = 0; i < 1000; i++) reservoir.update(i);
reservoir.getSamples(); // 10 uniformly chosen items

const density = new DensitySketch({ k: 32, dim: 2 });
for (let i = 0; i < 1000; i++) density.update([Math.cos(i), Math.sin(i)]);
density.getEstimate([1, 0]); // higher near the data than far from it
```

These examples are executed as part of the test suite (`test/readme-examples.test.ts`).

## Hashing input values

To get identical sketches in every language, a value must be hashed as the same bytes. Hashing
sketches accept `number | bigint | string | Uint8Array | ArrayBufferView`:

| Input                                    | Hashed as                      | Java / C++ equivalent                    |
| ---------------------------------------- | ------------------------------ | ---------------------------------------- |
| integer `number`, `bigint`               | 8-byte little-endian int64     | `update(long)` / `update(int64_t)`       |
| non-integer `number`, `NaN`, `±Infinity` | canonical IEEE-754 double      | `update(double)`                         |
| `string`                                 | UTF-8 bytes (empty is ignored) | `update(String)` / `update(std::string)` |
| `Uint8Array` / any `ArrayBufferView`     | raw bytes (empty is ignored)   | `update(byte[])`                         |

Because `2.0 === 2` in JavaScript, an integral double is hashed as an integer. When the other side
of your pipeline calls `update(double)` with integral values, use `updateDouble(x)`. Custom seeds
are supported everywhere (`seed: 12345n`); sketches built with different seeds cannot be merged.

## Compatibility

Compatibility with the reference implementations is tested three ways, using exact equality
except for the documented floating-point differences:

1. Sketches serialized by C++, Java and Python (including historical formats) are read here, and
   estimates, bounds, ranks, quantiles and retained items are checked against the reference.
2. Sketches serialized here are read by current C++ and Java; their queries follow each
   reference's documented arithmetic. Python 5.2 reads and round-trips the same images, with its
   t-Digest differences checked using the version-specific comparisons in the compatibility guide.
3. For deterministic sketches (Theta, Tuple, HLL, CPC, Count-Min, Bloom, Frequent Items, and every
   sketch in exact mode), the same input must produce byte-identical serialized output.

Randomized sketches (KLL, Quantiles, REQ, VarOpt, EBPPS, Reservoir, Density) make random choices,
so their bytes differ between runs in every implementation; for those the guarantee is that any
serialized state reads back identically in both directions. Where the C++ and Java references
disagree with each other, this library follows C++ and the difference is documented in the
relevant class. Bounds that involve `exp`, `log` or `pow` use correctly rounded functions, so
they can differ by one ulp from C++ on the rare inputs where the C library is not correctly
rounded (one such case appears in the fixtures). Details, including a few reference bugs found during the port, are in
[compatibility notes](COMPATIBILITY.md).

## Randomness

Randomized sketches take an optional `random` source. The default uses `Math.random()`; pass a
seeded `Xoshiro128Random` (or any object with `nextDouble(): number`) for reproducible results.

## Performance

Node.js 24 on x86-64 (`npm run bench`, best of 5 runs of 2 million updates):

| Sketch                                 | ns / update | Serialized size |
| -------------------------------------- | ----------: | --------------: |
| `UpdateThetaSketch` lgK=12, integers   |          48 |           57 KB |
| `UpdateThetaSketch` lgK=12, strings    |         133 |                 |
| `HllSketch` lgK=12 HLL_4, integers     |          52 |          2.1 KB |
| `HllSketch` lgK=12 HLL_8, strings      |         121 |          4.1 KB |
| `CpcSketch` lgK=11, integers           |          54 |          1.3 KB |
| `ArrayOfDoublesUpdateSketch` lgK=12    |          54 |                 |
| `KllDoublesSketch` k=200               |          50 |          5.1 KB |
| `QuantilesDoublesSketch` k=128         |          54 |          7.2 KB |
| `ReqFloatsSketch` k=12                 |          80 |          8.6 KB |
| `TDigestDouble` k=200                  |          96 |          4.7 KB |
| `FrequentLongsSketch` lgMaxMapSize=10  |          41 |                 |
| `FrequentItemsSketch<string>` lgMax=10 |         114 |                 |
| `CountMinSketch` 5 hashes × 1024       |         172 |           41 KB |
| `BloomFilter` 1M items, 1% FPP         |         143 |          1.2 MB |
| `VarOptSketch` k=1024                  |          30 |                 |
| `ReservoirLongsSketch` k=1024          |          27 |                 |

Hashing uses an allocation-free MurmurHash3 written in 32-bit integer arithmetic (about 33 ns per
64-bit key), and internal storage uses typed arrays throughout. Deserialization fully validates
the image, so a corrupted sketch is rejected rather than producing wrong answers later; that takes
about 20 µs for an lgK=12 HLL sketch and 35 µs for a 57 KB Theta sketch.

## Numeric precision

- Stream lengths and weights are JavaScript numbers, exact up to 2^53. Serialized sketches with
  larger counts are rejected rather than read with lost precision.
- Theta and Tuple hash values are 64-bit and stored as `bigint`s; their iterators yield `bigint`s.

## Development

```bash
npm install
npm run check          # typecheck, lint, format check, unit tests, build
npm run compat:setup   # creates .venv with the reference implementation (Python bindings of C++)
npm run test:compat    # cross-language tests; set DATASKETCHES_CPP and DATASKETCHES_JAVA_JAR for more
npm run bench
npm run docs:api       # API reference in docs/api
```

See [CONTRIBUTING.md](../CONTRIBUTING.md) and [docs/CONVENTIONS.md](CONVENTIONS.md).

## License

Apache License 2.0. This is a port of Apache DataSketches; see [NOTICE](../NOTICE) for attribution.
MurmurHash3 was written by Austin Appleby and is in the public domain.
