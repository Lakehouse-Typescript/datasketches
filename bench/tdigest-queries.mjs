// npm run build && node bench/tdigest-queries.mjs [path/to/baseline/dist/index.js]
// Time repeated queries on compressed digests, excluding ingestion and the first lookup.
import { pathToFileURL } from 'node:url';
import * as current from '../dist/index.js';

const baseline = process.argv[2] ? await import(pathToFileURL(process.argv[2]).href) : undefined;
const random = new current.Xoshiro128Random(152);
const values = Float64Array.from({ length: 100_000 }, () => random.nextDouble());
const probes = Float64Array.from({ length: 4096 }, () => random.nextDouble());
const splits = Array.from({ length: 99 }, (_, i) => (i + 1) / 100);
const dense = Array.from({ length: 999 }, (_, i) => (i + 1) / 1000);

function measure(name, digests, query, batch) {
  const samples = digests.map(() => []);
  for (let round = -2; round < 9; round++) {
    let checksum;
    for (let j = 0; j < digests.length; j++) {
      // Alternate the order to spread out changes in machine load.
      const idx = round % 2 === 0 ? j : digests.length - 1 - j;
      const digest = digests[idx];
      let count = 0;
      let sum;
      const start = performance.now();
      do {
        sum = 0;
        for (let i = 0; i < batch; i++) sum += query(digest, i);
        count += batch;
      } while (performance.now() - start < 50);
      const ns = ((performance.now() - start) * 1e6) / count;
      if (checksum !== undefined && checksum !== sum) throw new Error(name + ' checksum mismatch');
      checksum = sum;
      if (round >= 0) samples[idx].push(ns);
    }
  }
  const medians = samples.map((s) => s.sort((a, b) => a - b)[4]);
  const speedup = baseline ? ' (' + (medians[1] / medians[0]).toFixed(2) + 'x)' : '';
  console.log(name, medians.map((ns) => ns.toFixed(1)).join(' / ') + ' ns/call' + speedup);
}

console.log(process.version, process.arch, 'median of 9', baseline ? 'current / baseline' : 'current');
for (const type of ['TDigestDouble', 'TDigestFloat']) {
  for (const k of [200, 2000]) {
    const digests = (baseline ? [current, baseline] : [current]).map((ds) => {
      const digest = new ds[type]({ k });
      for (const value of values) digest.update(value);
      digest.compress();
      return digest;
    });
    console.log(type, 'k', k, 'centroids', [...digests[0]].length);
    measure('quantile', digests, (d, i) => d.getQuantile(probes[i]), probes.length);
    measure('rank', digests, (d, i) => d.getRank(probes[i]), probes.length);
    measure('CDF (99 splits)', digests, (d, i) => d.getCDF(splits)[i], splits.length);
    measure('CDF (999 splits)', digests, (d, i) => d.getCDF(dense)[i], 100);
    measure('PMF (999 splits)', digests, (d, i) => d.getPMF(dense)[i], 100);
  }
}
