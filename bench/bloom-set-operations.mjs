// Run node bench/bloom-set-operations.mjs after npm run build on both revisions.
import { strictEqual } from 'node:assert';
import { BloomFilter } from '../dist/filters.js';

const makeFilter = () => BloomFilter.createBySize(2 ** 26, 5, 9); // 8 MiB
const inputs = Array.from({ length: 4 }, makeFilter);
const reference = makeFilter();
for (let i = 0; i < 100_000; i++) {
  inputs[i % inputs.length].update(i);
  reference.update(i);
}
const expected = reference.getBitsUsed();

// Include the final count so both revisions do the same observable work.
const times = [];
for (let trial = 0; trial < 26; trial++) {
  const result = inputs[0].copy();
  const start = performance.now();
  for (let i = 1; i < inputs.length; i++) result.union(inputs[i]);
  const count = result.getBitsUsed();
  const elapsed = performance.now() - start;
  strictEqual(count, expected);
  if (trial >= 5) times.push(elapsed);
}
times.sort((a, b) => a - b);
console.log(process.version, '3 unions + getBitsUsed, 8 MiB per filter', {
  medianMs: times[10].toFixed(3),
  bitsUsed: expected,
});
