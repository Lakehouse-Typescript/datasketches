// Usage: node bench/quantile-batches.mjs after npm run build, on both revisions.
import { deepStrictEqual } from 'node:assert';
import { KllDoublesSketch } from '../dist/index.js';

const sketch = new KllDoublesSketch({ k: 8192 });
for (let i = 0; i < 8192; i++) sketch.update(i);
const view = sketch.getSortedView();

function measure(queries, batch, scalar) {
  deepStrictEqual(batch(), Array.from(queries, scalar));
  const repeats = Math.ceil(200000 / queries.length);
  const timings = [];
  let checksum = 0;
  for (let i = 0; i < 14; i++) {
    const start = performance.now();
    for (let j = 0; j < repeats; j++) {
      const results = batch();
      checksum += results[j % queries.length];
    }
    const elapsed = performance.now() - start;
    if (i >= 3) timings.push((elapsed * 1e3) / repeats);
  }
  timings.sort((a, b) => a - b);
  return { medianUs: timings[5].toFixed(3), checksum };
}

const dense = Float64Array.from({ length: 4097 }, (_, i) => i / 4096);
const shuffled = Float64Array.from(dense, (_, i) => dense[(i * 2654435761) % dense.length]);
const sparse = Float64Array.of(0, 0.5, 0.9, 0.99, 1);
for (const [name, ranks] of Object.entries({ dense, shuffled, sparse })) {
  const items = Int32Array.from(ranks, (rank) => Math.floor(rank * 8192));
  for (const inclusive of [true, false]) {
    const quantiles = measure(
      ranks,
      () => view.getQuantiles(ranks, inclusive),
      (rank) => view.getQuantile(rank, inclusive),
    );
    const itemRanks = measure(
      items,
      () => sketch.getRanks(items, inclusive),
      (item) => sketch.getRank(item, inclusive),
    );
    console.log(process.version, name, ranks.length, inclusive, { quantiles, itemRanks });
  }
}
