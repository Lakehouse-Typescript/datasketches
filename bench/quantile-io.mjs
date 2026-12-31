// Run node bench/quantile-io.mjs after npm run build on each revision.
import { deepStrictEqual, strictEqual } from 'node:assert';
import { KllDoublesSketch, QuantilesIntsSketch, ReqFloatsSketch, Xoshiro128Random } from '../dist/index.js';

function medianUs(operation, repeats) {
  const times = [];
  let checksum = 0;
  for (let trial = 0; trial < 20; trial++) {
    const start = performance.now();
    for (let i = 0; i < repeats; i++) checksum += operation();
    if (trial >= 5) times.push(((performance.now() - start) * 1000) / repeats);
  }
  strictEqual(checksum, operation() * repeats * 20);
  return times.sort((a, b) => a - b)[7].toFixed(2);
}

function measure(Sketch, k, n) {
  const sketch = new Sketch({ k, random: new Xoshiro128Random(123) });
  for (let i = 0; i < n; i++) sketch.update(((i * 7919) % 100003) - 50000);
  const bytes = sketch.serialize();
  deepStrictEqual(Sketch.deserialize(bytes).serialize(), bytes);
  const repeats = Math.ceil(131072 / sketch.getNumRetained());
  return {
    retained: sketch.getNumRetained(),
    bytes: bytes.length,
    writeUs: medianUs(() => sketch.serialize().length, repeats),
    readUs: medianUs(() => Sketch.deserialize(bytes).getN(), repeats),
  };
}

console.table({
  small: measure(KllDoublesSketch, 200, 16),
  KLL: measure(KllDoublesSketch, 8192, 100000),
  Quantiles: measure(QuantilesIntsSketch, 4096, 31 * 8192),
  REQ: measure(ReqFloatsSketch, 256, 100000),
});
