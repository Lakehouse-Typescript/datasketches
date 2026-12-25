# datasketches

Node.js 18+ · [npm][lh-pkg] · [Ecosystem][lh-hub]

TypeScript implementations of Apache DataSketches algorithms for distinct
counts, quantiles, frequent items, membership, and sampling. Serialized sketches
can be exchanged with Java, C++, and Python implementations.

[Quick start](#quick-start) · [Guides](docs/index.md) · [Development](#development) · [License](LICENSE)

## Quick start

```sh
npm install datasketches
```

Create an HLL sketch and estimate the number of distinct IDs:

Save this as `example.mjs` and run `node example.mjs`.
The estimate should be close to one million.

```js
import { HllSketch } from 'datasketches';

const sketch = new HllSketch({ lgConfigK: 12 });
for (let i = 0; i < 1_000_000; i++) sketch.update(`user-${i}`);
console.log(sketch.getEstimate());
```

The [examples guide](docs/guide.md) covers quantiles, set operations,
frequent items, filters, sampling, and serialization. See the
[compatibility notes](docs/COMPATIBILITY.md) for cross-language fixtures and
runtime details.

## Development

```sh
npm install
npm run check
```

See [contribution guidance](CONTRIBUTING.md) and
[API conventions](docs/CONVENTIONS.md).

## License

Apache-2.0. See [NOTICE](NOTICE) for attribution.

[lh-pkg]: https://www.npmjs.com/package/datasketches
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs
