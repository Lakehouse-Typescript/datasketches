// Run node bench/frequent-longs.mjs after npm run build on each revision.
import { deepStrictEqual, strictEqual } from 'node:assert';
import { FrequentLongsSketch } from '../dist/frequencies.js';

const n = 300_000;
const sketch = new FrequentLongsSketch({ lgMaxMapSize: 19 });
for (let i = 0; i < n; i++) {
  sketch.update((i - n / 2) * 65537, (i % 127) + 1);
}
const expected = sketch.serialize();
const save = [];
const load = [];
for (let trial = 0; trial < 31; trial++) {
  const start = performance.now();
  const bytes = sketch.serialize();
  const mid = performance.now();
  const restored = FrequentLongsSketch.deserialize(bytes);
  const end = performance.now();
  deepStrictEqual(bytes, expected);
  strictEqual(restored.getNumActiveItems(), n);
  strictEqual(restored.getTotalWeight(), sketch.getTotalWeight());
  strictEqual(restored.getEstimate(0), sketch.getEstimate(0));
  if (trial >= 6) {
    save.push(mid - start);
    load.push(end - mid);
  }
}
const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3);
console.log(process.version, 'FrequentLongsSketch', {
  entries: n,
  bytes: expected.length,
  medianSerializeMs: median(save),
  medianDeserializeMs: median(load),
});
