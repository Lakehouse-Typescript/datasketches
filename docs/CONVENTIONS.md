# Implementation conventions

This library is a faithful TypeScript port of [Apache DataSketches](https://datasketches.apache.org/).
The reference is the C++ implementation (`datasketches-cpp`), whose binary formats are shared
with Java and Python. **Every sketch must be binary compatible with the reference**: bytes
serialized by C++/Java/Python deserialize here, and bytes serialized here deserialize there,
with identical estimates, bounds, ranks and quantiles.

## Layout

```
src/common/            shared core (hashing, byte I/O, SerDe, sorted view, RNG, bits)
src/<family>/          one directory per sketch family; index.ts is the public surface
test/<family>/         vitest unit + fixture tests (no Python needed to run)
test/fixtures/<family> binary fixtures produced by the reference implementation
compat/python/         Python scripts using the official `datasketches` package (C++ bindings)
compat/cpp/            small C++ programs compiled against datasketches-cpp headers
                       (headers located via $DATASKETCHES_CPP)
compat/java/           single-file Java programs run against the datasketches-java jar
                       (`java -cp $DATASKETCHES_JAVA_JAR X.java`), for Java-only formats
compat/<family>.compat.test.ts  TS -> reference round trips (vitest -c vitest.compat.config.ts)
```

Families: `theta`, `tuple`, `hll`, `cpc`, `kll`, `quantiles`, `req`, `tdigest`, `frequencies`,
`count` (Count-Min), `filters` (Bloom), `sampling` (VarOpt, EBPPS, Reservoir), `density`.

## Language rules

- TypeScript strict mode, ES2022, **erasable syntax only** (no `enum`, `namespace`, or
  constructor parameter properties). Use `const` objects plus union types for enumerations:
  ```ts
  export const TgtHllType = { HLL_4: 0, HLL_6: 1, HLL_8: 2 } as const;
  export type TgtHllType = (typeof TgtHllType)[keyof typeof TgtHllType];
  ```
- Extension-less relative imports (`import { x } from '../common/hash'`), `import type` for types.
- No runtime dependencies.
- TSDoc (`/** ... */`) on every exported class, method and type, written for users.
  Mention the C++/Java source a file was ported from in a short header comment.
- Never use `Math.exp`, `Math.log`, `Math.pow` (or `log2`, `log10`, ...) in library code: their
  accuracy is engine-dependent. Use `crExp`, `crLog`, `crPow` from `src/common/cr-math.ts`
  (enforced by lint). `Math.sqrt` and basic arithmetic are exactly rounded and fine.
- Keep hot paths allocation-free: typed arrays (`Uint8Array`, `Uint32Array`, `Float64Array`,
  `BigUint64Array`) for internal storage, no closures or temporary objects per update.

## Numbers

- Counts, stream lengths (`n`) and weights are `number` (exact up to 2^53).
- 64-bit hash values (Theta / Tuple) are `bigint` stored in `BigUint64Array`; the hash itself is
  computed with 32-bit math in `src/common/murmur3.ts` and converted once.
- HLL / CPC / Count-Min / Bloom work on the 32-bit halves of the hash directly; no bigint.
- Integer items whose wire format is int64 use `bigint` unless a `number` variant is natural.

## Hashing user input

All hashing sketches accept `update(value: SketchInput)` where
`SketchInput = number | bigint | string | Uint8Array | ArrayBufferView`, hashed with
`hashValue()` from `src/common/hash.ts`. This reproduces the reference overloads:
integers (safe-integer numbers and bigints) hash as int64, other numbers as canonical doubles,
strings as UTF-8 (empty string ignored), typed arrays as raw bytes (empty ignored).
Also offer `updateDouble(x)` where the reference has `update(double)`, so callers can force
double semantics for integral values. Seeds are `Seed = bigint | number`, default `DEFAULT_SEED`
(9001). Store the seed hash via `computeSeedHash()` and verify it on deserialization/merge.

## API shape

Mirror the Java/C++ API with TypeScript idioms:

- `PascalCase` classes with family-specific names (they are re-exported from the package root,
  so names must not collide across families): `UpdateThetaSketch`, `CompactThetaSketch`,
  `ThetaUnion`, `HllSketch`, `HllUnion`, `CpcSketch`, `KllSketch`, `ReqSketch`, ...
- Construction via an options object: `new UpdateThetaSketch({ lgK: 12, seed: 9001n })`.
  Builders are not needed. Validate options and throw `RangeError` with a clear message.
- Java-style accessor methods: `getEstimate()`, `getLowerBound(numStdDev)`,
  `getUpperBound(numStdDev)`, `isEmpty()`, `isEstimationMode()`, `getN()`, `getK()`,
  `getNumRetained()`, `getSerializedSizeBytes()`, `toString(...)`.
- `serialize(): Uint8Array` (or `serialize(serde)` for items sketches) and
  `static deserialize(bytes: Uint8Array, options?)` with a single options object
  (`{ seed, serde, comparator, random, kernel, ... }` as applicable; required when it must contain a
  `serde`). No positional seeds or serdes. Use `ByteWriter` / `ByteReader` from
  `src/common/byte-io.ts`. Malformed or truncated input must throw `SketchFormatError` (never return
  garbage, never read out of bounds, never loop forever, never allocate more than the image can
  justify). An accepted image must yield a fully consistent sketch: every query, merge, update and
  re-serialization must work. Support every serial version the C++ reference can read.
- Items sketches take a `Comparator<T>` (and a `SerDe<T>` only for (de)serialization):
  `new KllSketch<string>({ k: 200, comparator: stringComparator })`,
  `sketch.serialize(new StringSerDe())`, `KllSketch.deserialize(bytes, { serde, comparator })`.
  Provide convenient numeric variants (`KllDoublesSketch`, `KllFloatsSketch`, ...) where the
  reference has them. Numeric variants reject NaN updates silently exactly like the reference.
- Iteration via `[Symbol.iterator]()` returning plain objects.
- Quantile sketches (KLL, Quantiles, REQ) share: `update`, `merge`, `isEmpty`, `getK`, `getN`,
  `getNumRetained`, `isEstimationMode`, `getMinItem`, `getMaxItem`, `getRank(item, inclusive = true)`,
  `getQuantile(rank, inclusive = true)`, `getQuantiles(ranks, inclusive)`, `getCDF(splitPoints, inclusive)`,
  `getPMF(splitPoints, inclusive)`, `getNormalizedRankError(pmf)`, `getSortedView()`
  (`QuantilesSortedView` from `src/common/quantiles-sorted-view.ts`), `serialize`, `deserialize`.
  Queries on an empty sketch throw `Error`, like the reference. t-Digest follows its own reference
  API instead (`getMinValue`, `getMaxValue`, `getTotalWeight`, no inclusive flag, no sorted view).
- Unions: `update(sketch)` merges a sketch; where the reference union also accepts raw values
  (HLL), `update` accepts them too. Unions provide `getResult(...)`, `reset()`, `isEmpty()` and
  `toString()`.
- Internal members that other modules need but users must not call are tagged `@internal`; they
  are stripped from the published declarations, so no public signature may reference an
  `@internal` type.
- Errors: `RangeError` for invalid arguments, `TypeError` for wrong value types, `Error` for invalid
  state (e.g. query on empty sketch). Anything detected while deserializing, including a seed-hash
  or family mismatch, throws `SketchFormatError`; an incompatibility between two in-memory objects
  (merge, union, set operation with different seeds or parameters) throws `Error`.
- Randomized algorithms accept `random?: RandomSource` (`src/common/random.ts`), default
  `defaultRandom` (Math.random). Tests should pass a seeded `Xoshiro128Random`.

## Testing

Three layers, all required:

1. **Unit tests** (`test/<family>/*.test.ts`): port the relevant C++ tests (`<family>/test/*.cpp`)
   and Java tests, covering empty / exact / estimation modes, merging, edge cases, invalid
   arguments, and serialization round trips. Statistical tests use seeded randomness and
   tolerances derived from the sketch's error bounds; they must not be flaky.
2. **Fixture tests**: `compat/python/<family>_fixtures.py` (or a program in `compat/cpp/`) produces
   `test/fixtures/<family>/*.sk` plus a JSON file of expected values (estimates, bounds, ranks, ...)
   from the reference. Tests deserialize them and compare. For deterministic sketches (Theta, HLL,
   CPC, Count-Min, Bloom, Frequent Items, exact-mode quantiles) the TS-built sketch from the same
   input must serialize to **byte-identical** output. Keep fixtures small (prefer < 100 KB each).
   Python: `.venv/bin/python` (create with `compat/setup.sh`).
3. **Compat tests** (`compat/<family>.compat.test.ts`, run with
   `npx vitest run -c vitest.compat.config.ts compat/<family>.compat.test.ts`): TS serializes
   sketches into a temp dir, `compat/python/<family>_verify.py` deserializes them with the reference
   and prints JSON, and the test compares results. Use `compat/helpers.ts`; skip with
   `describe.skipIf(!pythonAvailable())`. Note that `describe.skipIf` still evaluates the
   suite body, so calls into the reference belong in `beforeAll` / `it`, never at the top
   level of the `describe` callback.

## Quality gates

Before considering a family done, all of these must pass for its files:

```bash
npx tsc --noEmit -p tsconfig.json
npx eslint src/<family> test/<family> compat
npx prettier --check src/<family> test/<family> compat
npx vitest run test/<family>
npx vitest run -c vitest.compat.config.ts compat/<family>.compat.test.ts
```
