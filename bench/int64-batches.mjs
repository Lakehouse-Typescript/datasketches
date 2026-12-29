// Run with node bench/int64-batches.mjs after npm run build.
import assert from 'node:assert/strict';
import { HllSketch, UpdateThetaSketch } from '../dist/index.js';

const ids = BigInt64Array.from({ length: 131072 }, (_, i) => 9007199254740992n + BigInt((i * 173) % 92009));
const validity = new Uint8Array(ids.length / 8);
for (let i = 0; i < ids.length; i++) if (i % 9 !== 4) validity[i >> 3] |= 1 << (i & 7);

function measure(Sketch, serialize) {
  const times = { scalar: [], batch: [] };
  for (let i = 0; i < 16; i++) {
    const sketches = { scalar: new Sketch(), batch: new Sketch() };
    for (const method of i % 2 ? ['batch', 'scalar'] : ['scalar', 'batch']) {
      const sketch = sketches[method];
      const start = performance.now();
      if (method === 'batch') {
        sketch.updateInt64s(ids, { validity });
      } else {
        for (let j = 0; j < ids.length; j++) {
          if (validity[j >> 3] & (1 << (j & 7))) sketch.update(ids[j]);
        }
      }
      const elapsed = performance.now() - start;
      if (i >= 3) times[method].push(elapsed);
    }
    assert.deepEqual(serialize(sketches.batch), serialize(sketches.scalar));
  }
  const rate = (samples) => (ids.length / samples.sort((a, b) => a - b)[6] / 1000).toFixed(2);
  return { 'scalar M rows/s': rate(times.scalar), 'batch M rows/s': rate(times.batch) };
}

console.table({
  HLL: measure(HllSketch, (s) => s.serializeCompact()),
  Theta: measure(UpdateThetaSketch, (s) => s.compact().serialize()),
});
