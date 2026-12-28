# DataSketches — Streaming statistics in TypeScript

Estimate distinct counts, quantiles and frequent items with Apache DataSketches algorithms. Combine samples from separate streams and share serialized sketches with Java, C++ and Python applications.

Node.js 18+ · [`datasketches` on npm](https://www.npmjs.com/package/datasketches) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/datasketches/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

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

[Combine samples](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md#combine-reservoirs-of-different-sizes) · [Estimate a median](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md#count-distinct-ids-and-estimate-the-median)

[Examples](docs/guide.md) · [Compatibility](docs/COMPATIBILITY.md) · [Buffers and development](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md) · [Contributing](CONTRIBUTING.md)
