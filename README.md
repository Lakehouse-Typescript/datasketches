# DataSketches - Estimate distinct counts and quantiles in TypeScript

Estimate how many people visited a site, the median response time or which items appeared most often. DataSketches keeps a compact summary of each stream in TypeScript. You can combine summaries and share them with Apache DataSketches applications in Java, C++ and Python.

Node.js 18+ · [`datasketches` on npm](https://www.npmjs.com/package/datasketches) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [Summarize a batch of predictions](#summarize-a-batch-of-predictions) · [Features](https://github.com/Lakehouse-Typescript/datasketches/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE) · [Notice](NOTICE)

## Quick start

Estimate the number of distinct users in a stream of 200,000 events. Each of the 100,000 users appears twice.

```sh
npm install datasketches
```

Save this as `example.mjs` and run `node example.mjs`. The example uses a HyperLogLog sketch.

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

You’ll get an estimate of about `99,760` distinct IDs, close to the actual count of `100,000`. `lower` and `upper` give the bounds at two standard deviations.

### Share a sketch

Send the bytes from `sketch.serializeCompact()` to another process. In TypeScript, call `HllSketch.deserialize(bytes)` to pick up where you left off. When sharing sketches across languages, represent each input the same way, especially integers and doubles.

[Count 64-bit Arrow IDs](GUIDE.md#count-64-bit-ids-in-arrow-batches) · [Combine samples](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md#combine-reservoirs-of-different-sizes) · [Estimate a median](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md#count-distinct-ids-and-estimate-the-median)

## Summarize a batch of predictions

The [columnar training example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/independent-packages.md#train-on-columns) feeds model predictions into a KLL sketch. Compare the minimum, median and maximum with the predictions from the plain-array model.

[Examples](docs/guide.md) · [Compatibility](docs/COMPATIBILITY.md) · [Buffers and development](https://github.com/Lakehouse-Typescript/datasketches/blob/main/GUIDE.md) · [Contributing](CONTRIBUTING.md)

## Run the example locally

From the repository root, run `npm run demo` after installing dependencies to try the [local example](examples/quickstart.mjs). Compare the estimated count and its bounds with 100,000 distinct users.

## Install from source

From the repository root, install this checkout in a temporary project. The last command creates an empty sketch and prints its estimate, `0`.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { HllSketch } from 'datasketches'; console.log(new HllSketch({ lgConfigK: 12 }).getEstimate())")
```
