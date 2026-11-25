// Throughput benchmarks against the built package (run `npm run build` first).
// Usage: node bench/run.mjs [filter]
// Reports nanoseconds per update and serialize/deserialize times for typical configurations.
import * as ds from '../dist/index.js';

const filter = process.argv[2] ?? '';
const rnd = new ds.Xoshiro128Random(1);

function time(fn, iterations) {
  // warm up, then take the best of 5 runs
  fn(Math.max(1000, iterations / 10));
  let best = Infinity;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    fn(iterations);
    best = Math.min(best, performance.now() - t0);
  }
  return (best * 1e6) / iterations; // ns per iteration
}

const rows = [];
function bench(name, n, make, update, extra = {}) {
  if (filter && !name.toLowerCase().includes(filter.toLowerCase())) return;
  let sketch;
  const ns = time((iters) => {
    sketch = make();
    update(sketch, iters);
  }, n);
  const row = { sketch: name, 'ns/update': ns.toFixed(1), 'M updates/s': (1000 / ns).toFixed(1) };
  if (extra.serialize) {
    const bytes = extra.serialize(sketch);
    row.bytes = bytes.length;
    row['serialize µs'] = (
      time((k) => {
        for (let i = 0; i < k; i++) extra.serialize(sketch);
      }, 200) / 1000
    ).toFixed(1);
    if (extra.deserialize) {
      row['deserialize µs'] = (
        time((k) => {
          for (let i = 0; i < k; i++) extra.deserialize(bytes);
        }, 200) / 1000
      ).toFixed(1);
    }
  }
  rows.push(row);
}

const N = 2_000_000;
const ints = (s, n) => {
  for (let i = 0; i < n; i++) s.update(i);
};
const strs = Array.from({ length: 1 << 16 }, (_, i) => `user-${i * 2654435761}`);
const strings = (s, n) => {
  for (let i = 0; i < n; i++) s.update(strs[i & 0xffff]);
};
const doubles = (s, n) => {
  for (let i = 0; i < n; i++) s.update(rnd.nextDouble());
};

bench('UpdateThetaSketch lgK=12 (ints)', N, () => new ds.UpdateThetaSketch({ lgK: 12 }), ints, {
  serialize: (s) => s.compact().serialize(),
  deserialize: (b) => ds.CompactThetaSketch.deserialize(b),
});
bench('UpdateThetaSketch lgK=12 (strings)', N, () => new ds.UpdateThetaSketch({ lgK: 12 }), strings);
bench(
  'HllSketch lgK=12 HLL_4 (ints)',
  N,
  () => new ds.HllSketch({ lgConfigK: 12, tgtHllType: ds.TgtHllType.HLL_4 }),
  ints,
  {
    serialize: (s) => s.serializeCompact(),
    deserialize: (b) => ds.HllSketch.deserialize(b),
  },
);
bench(
  'HllSketch lgK=12 HLL_8 (ints)',
  N,
  () => new ds.HllSketch({ lgConfigK: 12, tgtHllType: ds.TgtHllType.HLL_8 }),
  ints,
);
bench(
  'HllSketch lgK=12 HLL_8 (strings)',
  N,
  () => new ds.HllSketch({ lgConfigK: 12, tgtHllType: ds.TgtHllType.HLL_8 }),
  strings,
);
bench('CpcSketch lgK=11 (ints)', N, () => new ds.CpcSketch({ lgK: 11 }), ints, {
  serialize: (s) => s.serialize(),
  deserialize: (b) => ds.CpcSketch.deserialize(b),
});
bench('KllDoublesSketch k=200', N, () => new ds.KllDoublesSketch({ k: 200, random: rnd }), doubles, {
  serialize: (s) => s.serialize(),
  deserialize: (b) => ds.KllDoublesSketch.deserialize(b),
});
bench('KllFloatsSketch k=200', N, () => new ds.KllFloatsSketch({ k: 200, random: rnd }), doubles);
bench(
  'QuantilesDoublesSketch k=128',
  N,
  () => new ds.QuantilesDoublesSketch({ k: 128, random: rnd }),
  doubles,
  {
    serialize: (s) => s.serialize(),
    deserialize: (b) => ds.QuantilesDoublesSketch.deserialize(b),
  },
);
bench('ReqFloatsSketch k=12', N, () => new ds.ReqFloatsSketch({ k: 12, random: rnd }), doubles, {
  serialize: (s) => s.serialize(),
  deserialize: (b) => ds.ReqFloatsSketch.deserialize(b),
});
bench('TDigestDouble k=200', N, () => new ds.TDigestDouble({ k: 200 }), doubles, {
  serialize: (s) => s.serialize(),
  deserialize: (b) => ds.TDigestDouble.deserialize(b),
});
bench(
  'FrequentLongsSketch lgMax=10',
  N,
  () => new ds.FrequentLongsSketch({ lgMaxMapSize: 10 }),
  (s, n) => {
    for (let i = 0; i < n; i++) s.update(Math.floor(1000 / (1 + rnd.nextDouble() * 999)));
  },
);
bench(
  'FrequentItemsSketch<string> lgMax=10',
  N,
  () => new ds.FrequentItemsSketch({ lgMaxMapSize: 10 }),
  strings,
);
bench(
  'CountMinSketch 5x1024 (ints)',
  N,
  () => new ds.CountMinSketch({ numHashes: 5, numBuckets: 1024 }),
  ints,
  {
    serialize: (s) => s.serialize(),
    deserialize: (b) => ds.CountMinSketch.deserialize(b),
  },
);
bench('BloomFilter n=1e6 fpp=1% (ints)', N, () => ds.BloomFilter.createByAccuracy(1_000_000, 0.01), ints, {
  serialize: (s) => s.serialize(),
  deserialize: (b) => ds.BloomFilter.deserialize(b),
});
bench(
  'VarOptSketch k=1024',
  N,
  () => new ds.VarOptSketch({ k: 1024, random: rnd }),
  (s, n) => {
    for (let i = 0; i < n; i++) s.update(i, 1 + rnd.nextDouble());
  },
);
bench(
  'EbppsSketch k=1024',
  N / 4,
  () => new ds.EbppsSketch({ k: 1024, random: rnd }),
  (s, n) => {
    for (let i = 0; i < n; i++) s.update(i, 1 + rnd.nextDouble());
  },
);
bench('ReservoirLongsSketch k=1024', N, () => new ds.ReservoirLongsSketch({ k: 1024, random: rnd }), ints);
bench(
  'DensitySketch k=32 dim=3',
  N / 20,
  () => new ds.DensitySketch({ k: 32, dim: 3, random: rnd }),
  (s, n) => {
    for (let i = 0; i < n; i++) s.update([rnd.nextDouble(), rnd.nextDouble(), rnd.nextDouble()]);
  },
);
if (ds.UpdateTupleSketch && ds.IntegerSummaryPolicy) {
  bench(
    'ArrayOfDoublesUpdateSketch lgK=12',
    N,
    () => new ds.ArrayOfDoublesUpdateSketch({ lgK: 12, numValues: 1 }),
    (s, n) => {
      const v = [1];
      for (let i = 0; i < n; i++) s.update(i, v);
    },
  );
}

console.log(`Node ${process.version}, ${process.arch}`);
console.table(rows);
