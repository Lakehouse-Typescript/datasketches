// npm run build && node bench/tdigest-merge.mjs [path/to/baseline/dist/tdigest.js]
import { deepStrictEqual } from 'node:assert';
import { pathToFileURL } from 'node:url';
import * as current from '../dist/tdigest.js';

const versions = [current];
if (process.argv[2]) {
  versions.push(await import(pathToFileURL(process.argv[2]).href));
}

// Each worker has already compressed its partition. Interleave their ranges
// and include repeated values so the merge must preserve the order of ties.
function makeReducer(Digest, k) {
  const parts = Array.from({ length: 16 }, (_, worker) => {
    const part = new Digest({ k });
    for (let i = 0; i < 20_000; i++) {
      part.update(Math.floor((i * 16 + worker) / 5));
    }
    part.compress();
    return part;
  });
  return () => {
    const result = new Digest({ k });
    for (const part of parts) {
      result.merge(part);
    }
    return result;
  };
}

// Use main-thread CPU time when available to reduce noise on shared hosts.
function now() {
  if (!process.threadCpuUsage) {
    return performance.now();
  }
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
}

console.log(process.version, process.arch, '16 compressed partitions, 320,000 values');
console.log(
  'median of 11,',
  process.threadCpuUsage ? 'CPU ms' : 'wall ms',
  versions.length > 1 ? 'current / baseline' : 'current',
);
for (const type of ['TDigestDouble', 'TDigestFloat']) {
  for (const k of [200, 2000]) {
    const reducers = versions.map((ds) => makeReducer(ds[type], k));
    const expected = reducers[0]().serialize();
    const samples = reducers.map(() => []);
    const batch = k === 200 ? 50 : 5;
    for (let round = -3; round < 11; round++) {
      for (let j = 0; j < reducers.length; j++) {
        const index = round % 2 === 0 ? j : reducers.length - j - 1;
        const reduce = reducers[index];
        let result;
        const start = now();
        for (let i = 0; i < batch; i++) {
          result = reduce();
        }
        const elapsed = now() - start;
        deepStrictEqual(result.serialize(), expected);
        if (round >= 0) {
          samples[index].push(elapsed / batch);
        }
      }
    }
    const medians = samples.map((s) => s.sort((a, b) => a - b)[5]);
    const speedup = versions.length > 1 ? ` (${(medians[1] / medians[0]).toFixed(2)}x)` : '';
    console.log(type, 'k', k, medians.map((x) => x.toFixed(3)).join(' / ') + speedup);
  }
}
