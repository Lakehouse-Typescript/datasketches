# DataSketches sampling, quantiles and buffers

[Project overview](README.md) · [Quick start](README.md#quick-start) · [Features](FEATURES.md)

[Development](#development) · [Byte offsets](#read-a-sketch-at-a-byte-offset)

## Combine reservoirs of different sizes

```js
import { ReservoirItemsSketch, ReservoirItemsUnion } from 'datasketches/sampling';

const union = new ReservoirItemsUnion({ maxK: 32 });
for (const k of [16, 64]) {
  const sample = new ReservoirItemsSketch({ k });
  for (let i = 0; i < 100; i++) sample.update(k + ':' + i);
  union.update(sample);
}
const result = union.getResult();
if (result) console.log(result.getN(), result.getK()); // 200 16
```

`maxK` is a ceiling. The first stream already sampled 100 items into 16
slots, so this union keeps an effective capacity of 16. Size downstream
buffers from `getResult().getK()` after adding the inputs.

## Count distinct IDs and estimate the median

Feed the same observations into both sketches. HLL bounds describe the
distinct count at two standard deviations. KLL reports a normalized rank
error for a single quantile. A rank error of 0.01 around the median means
the estimated value targets ranks 0.49 through 0.51 in the sorted input.

```js
import { HllSketch, KllDoublesSketch } from 'datasketches';

const distinct = new HllSketch({ lgConfigK: 12 });
const values = new KllDoublesSketch({ k: 200 });
for (let i = 0; i < 10000; i++) {
  const id = i % 1000;
  distinct.update(id);
  values.update(id);
}
console.log(distinct.getLowerBound(2), distinct.getEstimate(), distinct.getUpperBound(2));
console.log(values.getQuantile(0.5), values.getNormalizedRankError(false));
```

## Count 64-bit IDs in Arrow batches

`HllSketch`, `HllUnion` and `UpdateThetaSketch` accept an `int64` or `uint64`
vector from [arrow-typescript](https://www.npmjs.com/package/arrow-typescript).
Each call reads the vector's slice and skips nulls. Feed one column per record
batch to keep memory bounded by the current batch and the sketch.

```js
import { field, schema, tableFromArrays } from 'arrow-typescript';
import { HllSketch, UpdateThetaSketch } from 'datasketches';

const orders = tableFromArrays(
  { id: [9007199254740992n, null, 9007199254740993n, 9007199254740992n] },
  schema([field('id', 'int64')]),
);
const hll = new HllSketch();
const theta = new UpdateThetaSketch();
for (const batch of orders.batches) {
  const ids = batch.getChild('id');
  if (!ids) throw new Error('Expected an id column');
  hll.updateInt64s(ids);
  theta.updateInt64s(ids);
}
console.log(Math.round(hll.getEstimate()), theta.getEstimate()); // 2 2
```

For a `BigInt64Array` or `BigUint64Array`, pass the view directly to
`updateInt64s(values)`. Add `{ validity, bitOffset }` to share an Arrow bitmap
with a sliced view. The first element uses bit `bitOffset` (default zero),
counting from the least significant bit of the first byte. A set bit includes
the ID. Use `update(view)` when the entire view represents one binary key.

Batch updates hash the same 64 bits as scalar `bigint` updates. For example,
`18446744073709551615n` and `-1n` have the same bit pattern and count as one
key. Use a consistent signedness across partitions. Send
`hll.serializeCompact()` or `theta.compact().serialize()` to combine sketches
in another process. Run `node bench/int64-batches.mjs` after building to
compare scalar and batch throughput and verify identical bytes.

## Read numeric Arrow columns into KLL

Use `updateBatch` with a record batch column or a typed array of the same
physical type. `KllIntsSketch` takes `int32` or `Int32Array`, `KllFloatsSketch`
takes `float32` or `Float32Array`, and `KllDoublesSketch` takes `float64` or
`Float64Array`. The sketch processes values in row order and skips nulls and
floating-point NaNs. Slices retain their original bitmap offsets.

```js
import { field, schema, tableFromArrays } from 'arrow-typescript';
import { KllIntsSketch } from 'datasketches';

const trips = tableFromArrays({ seconds: [30, null, 60, 90] }, schema([field('seconds', 'int32')]));
const durations = new KllIntsSketch();
for (const batch of trips.batches) {
  const column = batch.getChild('seconds');
  if (column) durations.updateBatch(column);
}
console.log(durations.getN(), durations.getQuantile(0.5)); // 3, 60
console.log(durations.getRanks(Int32Array.of(60, 30, 60))); // [2/3, 1/3, 2/3]
```

KLL, REQ, classic Quantiles and their sorted views accept typed arrays in `getRanks`. The result is a plain
`number[]` so fractional ranks keep their precision even for integer inputs.
Queries keep their input order and can repeat. For large batches, supplying
values in comparator order lets the sketch scan its sorted view once.
Pass `false` as the second argument to count only values strictly below each query.

When calling `updateBatch` with a typed array, supply `{ validity, bitOffset }`
to select valid rows using the same bit order as `updateInt64s`. Arrow vectors carry their own bitmap.
Use a seeded random source to reproduce the compaction choices of a scalar loop.

## Read a sketch inside a larger buffer

`new ByteReader(bytes, offset, length)` sets a byte window. Positions are
absolute, so `reader.seek(offset)` rewinds to its start. Use safe integer
offsets and lengths. Seeking past either edge raises `SketchFormatError`
and keeps the previous position.

## Narrow caught errors

Import `isSketchFormatError` from `datasketches` or `datasketches/errors`.
`isSketchFormatError(error)` narrows a caught value to `SketchFormatError`.
Inspect the message to locate the invalid sketch data.

## Development

```sh
npm install
npm run check
```

See [contribution guidance](CONTRIBUTING.md) and
[API conventions](docs/CONVENTIONS.md).

### Read a sketch at a byte offset

Use a slice of a larger Node.js buffer to exercise unaligned reads. The Bloom
filter fixture also checks that modifying the source after loading leaves the
sketch intact.

```sh
npx --no-install vitest run test/common/byte-io-buffer.test.ts
```
