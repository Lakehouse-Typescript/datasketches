// Every code example in README.md is mirrored here, so the documentation cannot drift from
// the API. Keep the two in sync: when an example changes in the README, change it here too.
import { describe, expect, it } from 'vitest';
import {
  AccumulatorPolicy,
  BloomFilter,
  CompactThetaSketch,
  CountMinSketch,
  CpcSketch,
  CpcUnion,
  DensitySketch,
  FrequentItemsErrorType,
  FrequentItemsSketch,
  HllSketch,
  HllUnion,
  KllDoublesSketch,
  KllSketch,
  QuantilesDoublesSketch,
  ReqFloatsSketch,
  ReservoirItemsSketch,
  StringSerDe,
  TDigestDouble,
  TgtHllType,
  ThetaANotB,
  ThetaIntersection,
  ThetaJaccardSimilarity,
  ThetaUnion,
  TupleUnion,
  UpdateThetaSketch,
  UpdateTupleSketch,
  VarOptSketch,
  Xoshiro128Random,
  stringComparator,
  CompactTupleSketch,
  Int32SerDe,
} from '../src/index';

describe('README examples', () => {
  it('quick start: HLL distinct count', () => {
    const sketch = new HllSketch({ lgConfigK: 12 });
    for (let i = 0; i < 100_000; i++) {
      const id = `user-${i}`;
      sketch.update(id);
      sketch.update(id);
    }
    const estimate = sketch.getEstimate();
    expect(sketch.getLowerBound(2)).toBeLessThan(estimate);
    expect(sketch.getUpperBound(2)).toBeGreaterThan(estimate);
    const bytes = sketch.serializeCompact(); // ~2 KB, readable by Java, C++ and Python
    const copy = HllSketch.deserialize(bytes);
    expect(Math.abs(estimate / 100_000 - 1)).toBeLessThan(0.05);
    expect(copy.getEstimate()).toBe(estimate);
  });

  it('theta: set operations', () => {
    const a = new UpdateThetaSketch({ lgK: 12 });
    const b = new UpdateThetaSketch({ lgK: 12 });
    for (let i = 0; i < 100_000; i++) a.update(i);
    for (let i = 50_000; i < 150_000; i++) b.update(i);

    const union = new ThetaUnion({ lgK: 12 });
    union.update(a);
    union.update(b);
    const all = union.getResult(); // ~150,000

    const intersection = new ThetaIntersection();
    intersection.update(a);
    intersection.update(b);
    const both = intersection.getResult(); // ~50,000

    const onlyA = new ThetaANotB().compute(a, b); // ~50,000
    const [lower, jaccard, upper] = ThetaJaccardSimilarity.jaccard(a, b); // ~0.33

    const bytes = all.serialize(); // or all.serializeCompressed()
    const restored = CompactThetaSketch.deserialize(bytes);

    expect(Math.abs(all.getEstimate() / 150_000 - 1)).toBeLessThan(0.05);
    expect(Math.abs(both.getEstimate() / 50_000 - 1)).toBeLessThan(0.1);
    expect(Math.abs(onlyA.getEstimate() / 50_000 - 1)).toBeLessThan(0.1);
    expect(lower).toBeLessThanOrEqual(jaccard);
    expect(upper).toBeGreaterThanOrEqual(jaccard);
    expect(Math.abs(jaccard - 1 / 3)).toBeLessThan(0.05);
    expect(restored.getEstimate()).toBe(all.getEstimate());
    expect(all.getLowerBound(2)).toBeLessThan(all.getEstimate());
  });

  it('hll: union across lgK and types', () => {
    const s1 = new HllSketch({ lgConfigK: 12, tgtHllType: TgtHllType.HLL_4 });
    const s2 = new HllSketch({ lgConfigK: 14, tgtHllType: TgtHllType.HLL_8 });
    for (let i = 0; i < 50_000; i++) s1.update(i);
    for (let i = 25_000; i < 75_000; i++) s2.update(i);
    const union = new HllUnion({ lgMaxK: 12 });
    union.update(s1);
    union.update(s2);
    const result = union.getResult(TgtHllType.HLL_4); // ~75,000
    expect(Math.abs(result.getEstimate() / 75_000 - 1)).toBeLessThan(0.05);
  });

  it('cpc: most compact distinct counting', () => {
    const a = new CpcSketch({ lgK: 11 });
    const b = new CpcSketch({ lgK: 11 });
    for (let i = 0; i < 10_000; i++) a.update(i);
    for (let i = 5_000; i < 15_000; i++) b.update(i);
    const union = new CpcUnion({ lgK: 11 });
    union.update(a);
    union.update(b);
    const result = union.getResult();
    expect(Math.abs(result.getEstimate() / 15_000 - 1)).toBeLessThan(0.05);
    expect(CpcSketch.deserialize(result.serialize()).getEstimate()).toBe(result.getEstimate());
  });

  it('kll: quantiles of numbers and strings', () => {
    const latencies = new KllDoublesSketch({ k: 200 });
    for (let i = 1; i <= 100_000; i++) latencies.update(i / 1000);
    const p99 = latencies.getQuantile(0.99); // ~99
    const rank = latencies.getRank(50); // ~0.5
    const [p50, p90] = latencies.getQuantiles([0.5, 0.9]);
    const histogram = latencies.getPMF([25, 50, 75]); // 4 buckets, each ~0.25
    const bytes = latencies.serialize();
    const restored = KllDoublesSketch.deserialize(bytes);

    const words = new KllSketch<string>({ k: 200, comparator: stringComparator });
    for (const w of ['pear', 'apple', 'fig', 'kiwi', 'plum']) words.update(w);
    const median = words.getQuantile(0.5); // 'kiwi'
    const wordBytes = words.serialize(new StringSerDe());
    const wordsCopy = KllSketch.deserialize(wordBytes, {
      serde: new StringSerDe(),
      comparator: stringComparator,
    });

    expect(Math.abs(p99 - 99)).toBeLessThan(2);
    expect(Math.abs(rank - 0.5)).toBeLessThan(0.02);
    expect(p50!).toBeLessThan(p90!);
    expect(histogram).toHaveLength(4);
    expect(restored.getQuantile(0.99)).toBe(p99);
    expect(median).toBe('kiwi');
    expect(wordsCopy.getQuantile(0.5)).toBe('kiwi');
  });

  it('quantiles, req and t-digest', () => {
    const classic = new QuantilesDoublesSketch({ k: 128 });
    const req = new ReqFloatsSketch({ k: 12 }); // high-rank accuracy by default
    const digest = new TDigestDouble({ k: 100 });
    for (let i = 0; i < 100_000; i++) {
      const x = Math.sqrt(i);
      classic.update(x);
      req.update(x);
      digest.update(x);
    }
    expect(Math.abs(classic.getQuantile(0.5) - Math.sqrt(50_000))).toBeLessThan(5);
    expect(Math.abs(req.getQuantile(0.999) - Math.sqrt(99_900))).toBeLessThan(1);
    expect(Math.abs(digest.getQuantile(0.5) - Math.sqrt(50_000))).toBeLessThan(2);
    expect(req.getRankUpperBound(0.999, 2)).toBeGreaterThanOrEqual(0.999);
  });

  it('frequent items', () => {
    const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 6 });
    const words = 'the quick brown fox jumps over the lazy dog the end'.split(' ');
    for (let i = 0; i < 1000; i++) for (const w of words) sketch.update(w);
    const top = sketch.getFrequentItems(FrequentItemsErrorType.NO_FALSE_POSITIVES);
    // [{ item: 'the', estimate: 3000, lowerBound: 3000, upperBound: 3000 }, ...]
    const bytes = sketch.serialize(new StringSerDe());
    const copy = FrequentItemsSketch.deserialize(bytes, { serde: new StringSerDe() });
    expect(top[0]!.item).toBe('the');
    expect(top[0]!.estimate).toBe(3000);
    expect(copy.getEstimate('the')).toBe(3000);
  });

  it('count-min and bloom filter', () => {
    const cms = new CountMinSketch({
      numHashes: CountMinSketch.suggestNumHashes(0.95),
      numBuckets: CountMinSketch.suggestNumBuckets(0.01),
    });
    for (let i = 0; i < 10_000; i++) cms.update(i % 100, 2);
    const freq = cms.getEstimate(7); // >= 200, and <= 200 + 1% of total weight w.h.p.

    const bloom = BloomFilter.createByAccuracy(100_000, 0.01);
    bloom.update('item-1');
    const maybe = bloom.query('item-1'); // true
    const no = bloom.query('item-2'); // false (with probability ~99%)

    expect(freq).toBeGreaterThanOrEqual(200);
    expect(freq).toBeLessThanOrEqual(200 + 0.01 * 20_000);
    expect(maybe).toBe(true);
    expect(no).toBe(false);
  });

  it('tuple: distinct count with per-key aggregates', () => {
    // count distinct users and total spend per user, then merge across shards
    const shard1 = new UpdateTupleSketch<number, number>({ lgK: 12, policy: new AccumulatorPolicy() });
    const shard2 = new UpdateTupleSketch<number, number>({ lgK: 12, policy: new AccumulatorPolicy() });
    shard1.update('item-1', 10);
    shard1.update('item-2', 5);
    shard2.update('item-1', 7);
    const union = new TupleUnion<number>({ lgK: 12, policy: new AccumulatorPolicy() });
    union.update(shard1);
    union.update(shard2);
    const result = union.getResult();
    let total = 0;
    for (const { summary } of result) total += summary;
    const bytes = result.serialize(new Int32SerDe()); // Python: PyIntsSerDe
    const restored = CompactTupleSketch.deserialize(bytes, { serde: new Int32SerDe() });
    expect(result.getEstimate()).toBe(2);
    expect(total).toBe(22);
    expect(bytes.length).toBeGreaterThan(0);
    expect(restored.getEstimate()).toBe(2);
  });

  it('sampling', () => {
    const random = new Xoshiro128Random(42); // seeded for reproducibility (optional)
    const varopt = new VarOptSketch<string>({ k: 64, random });
    for (let i = 0; i < 10_000; i++) varopt.update(`order-${i}`, 1 + (i % 10));
    const est = varopt.estimateSubsetSum((item) => item.endsWith('7'));
    // est.estimate ~ 1/10 of the total weight 55,000, with lowerBound/upperBound

    const reservoir = new ReservoirItemsSketch<number>({ k: 10, random });
    for (let i = 0; i < 1000; i++) reservoir.update(i);
    const sample = reservoir.getSamples(); // 10 uniformly chosen items

    expect(est.totalSketchWeight).toBe(55_000);
    expect(est.lowerBound).toBeLessThanOrEqual(est.estimate);
    expect(est.upperBound).toBeGreaterThanOrEqual(est.estimate);
    expect(sample).toHaveLength(10);
  });

  it('density', () => {
    const density = new DensitySketch({ k: 32, dim: 2, random: new Xoshiro128Random(1) });
    for (let i = 0; i < 1000; i++) density.update([Math.cos(i), Math.sin(i)]);
    const nearCircle = density.getEstimate([1, 0]);
    const farAway = density.getEstimate([10, 10]);
    expect(nearCircle).toBeGreaterThan(farAway);
  });
});
