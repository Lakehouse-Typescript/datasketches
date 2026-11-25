// Shared smoke-test cases for the built bundles: every family is built, updated, serialized and
// deserialized, and the result is checked. Used by smoke.mjs (ESM) and smoke.cjs (CommonJS) so
// CI can verify the published artifacts on every supported Node.js version.
module.exports = function runSmoke(ds) {
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`smoke check failed: ${msg}`);
  };
  const close = (a, b, tol) => Math.abs(a / b - 1) < tol;
  const rnd = new ds.Xoshiro128Random(7);

  assert(ds.computeSeedHash(9001n) === 0x93cc, 'seed hash');

  const theta = new ds.UpdateThetaSketch({ lgK: 10 });
  for (let i = 0; i < 20000; i++) theta.update(i);
  const thetaCopy = ds.CompactThetaSketch.deserialize(theta.compact().serialize());
  assert(thetaCopy.getEstimate() === theta.getEstimate() && close(theta.getEstimate(), 20000, 0.1), 'theta');

  const tuple = new ds.UpdateTupleSketch({ lgK: 10, policy: new ds.AccumulatorPolicy() });
  tuple.update('a', 1);
  tuple.update('a', 2);
  const tupleCopy = ds.CompactTupleSketch.deserialize(tuple.compact().serialize(new ds.Int32SerDe()), {
    serde: new ds.Int32SerDe(),
  });
  assert([...tupleCopy][0].summary === 3, 'tuple');

  const hll = new ds.HllSketch({ lgConfigK: 11 });
  for (let i = 0; i < 20000; i++) hll.update(`k${i}`);
  assert(ds.HllSketch.deserialize(hll.serializeCompact()).getEstimate() === hll.getEstimate(), 'hll');

  const cpc = new ds.CpcSketch({ lgK: 10 });
  for (let i = 0; i < 20000; i++) cpc.update(i);
  assert(ds.CpcSketch.deserialize(cpc.serialize()).getEstimate() === cpc.getEstimate(), 'cpc');

  const kll = new ds.KllDoublesSketch({ k: 100, random: rnd });
  for (let i = 0; i < 10000; i++) kll.update(i);
  assert(ds.KllDoublesSketch.deserialize(kll.serialize()).getQuantile(0.5) === kll.getQuantile(0.5), 'kll');

  const q = new ds.QuantilesDoublesSketch({ k: 64, random: rnd });
  for (let i = 0; i < 10000; i++) q.update(i);
  assert(
    ds.QuantilesDoublesSketch.deserialize(q.serialize()).getQuantile(0.5) === q.getQuantile(0.5),
    'quantiles',
  );

  const req = new ds.ReqFloatsSketch({ k: 12, random: rnd });
  for (let i = 0; i < 10000; i++) req.update(i);
  assert(ds.ReqFloatsSketch.deserialize(req.serialize()).getQuantile(0.99) === req.getQuantile(0.99), 'req');

  const td = new ds.TDigestDouble({ k: 100 });
  for (let i = 0; i < 10000; i++) td.update(i);
  assert(ds.TDigestDouble.deserialize(td.serialize()).getQuantile(0.5) === td.getQuantile(0.5), 'tdigest');

  const fi = new ds.FrequentItemsSketch({ lgMaxMapSize: 5 });
  for (let i = 0; i < 1000; i++) fi.update(i % 3 === 0 ? 'hot' : `c${i}`);
  const fiCopy = ds.FrequentItemsSketch.deserialize(fi.serialize(new ds.StringSerDe()), {
    serde: new ds.StringSerDe(),
  });
  assert(fiCopy.getEstimate('hot') === fi.getEstimate('hot'), 'frequent items');

  const cms = new ds.CountMinSketch({ numHashes: 3, numBuckets: 64 });
  cms.update('x', 5);
  assert(ds.CountMinSketch.deserialize(cms.serialize()).getEstimate('x') >= 5, 'count-min');

  const bloom = ds.BloomFilter.createByAccuracy(1000, 0.01);
  bloom.update('x');
  assert(ds.BloomFilter.deserialize(bloom.serialize()).query('x'), 'bloom');

  const varopt = new ds.VarOptSketch({ k: 16, random: rnd });
  for (let i = 0; i < 1000; i++) varopt.update(i, 1 + (i % 5));
  assert(varopt.estimateSubsetSum(() => true).totalSketchWeight === 3000, 'varopt');

  const reservoir = new ds.ReservoirLongsSketch({ k: 16, random: rnd });
  for (let i = 0; i < 1000; i++) reservoir.update(i);
  assert(ds.ReservoirLongsSketch.deserialize(reservoir.serialize()).getN() === 1000, 'reservoir');

  const ebpps = new ds.EbppsSketch({ k: 16, random: rnd });
  for (let i = 0; i < 1000; i++) ebpps.update(i, 1);
  assert(ebpps.getN() === 1000, 'ebpps');

  const density = new ds.DensitySketch({ k: 16, dim: 2, random: rnd });
  for (let i = 0; i < 500; i++) density.update([i % 7, i % 11]);
  assert(density.getEstimate([3, 5]) > 0, 'density');

  return Object.keys(ds).length;
};
