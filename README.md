# DataSketches — Streaming statistics for TypeScript

Estimate distinct counts, quantiles, and frequent items with Apache DataSketches algorithms in TypeScript. Check membership, sample streams, and exchange serialized sketches with Java, C++, and Python applications.

Node.js 18+ · [`datasketches` on npm][lh-pkg] · [Ecosystem][lh-hub]

[Quick start](#quick-start) · [Cardinality and quantiles](#count-distinct-ids-and-estimate-the-median) · [Features](https://github.com/Lakehouse-Typescript/datasketches/blob/main/FEATURES.md) · [Guides](docs/index.md) · [Development](#development) · [License](LICENSE)

## Quick start

```sh
npm install datasketches
```

Save this as `example.mjs` and run `node example.mjs`. Each ID appears twice.
Look for an estimate close to 100,000 distinct IDs across 200,000 updates.
The lower and upper bounds describe the uncertainty at two standard deviations.

```js
import { HllSketch } from 'datasketches';

const sketch = new HllSketch({ lgConfigK: 12 });
for (let i = 0; i < 100_000; i++) {
  const id = `user-${i}`;
  sketch.update(id);
  sketch.update(id);
}
console.log({
  estimate: sketch.getEstimate(),
  lower: sketch.getLowerBound(2),
  upper: sketch.getUpperBound(2),
});
```

For another process or language, send the bytes from `sketch.serializeCompact()`.
In TypeScript, `HllSketch.deserialize(bytes)` restores the sketch for further updates.
Use the same input representation in each language, especially for integers and doubles.

The [examples guide](docs/guide.md) covers quantiles, set operations,
frequent items, filters, sampling, and serialization. See the
[compatibility notes](docs/COMPATIBILITY.md) for cross-language fixtures and
runtime details.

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

## License

Apache-2.0. See [NOTICE](NOTICE) for attribution.

[lh-pkg]: https://www.npmjs.com/package/datasketches
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
