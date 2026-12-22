import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { StringSerDe } from '../../src/common/serde';
import { CountMinSketch } from '../../src/count';
import { FrequentItemsSketch, FrequentLongsSketch } from '../../src/frequencies';
import { EbppsSketch, VarOptSketch, VarOptUnion } from '../../src/sampling';

const strings = new StringSerDe();
const random = (): Xoshiro128Random => new Xoshiro128Random(42);

describe('weighted sketch limits', () => {
  it('keeps Count-Min updates and merges atomic at the safe integer limit', () => {
    const sketch = new CountMinSketch({ numHashes: 3, numBuckets: 8 });
    sketch.update('a', -Number.MAX_SAFE_INTEGER);
    const image = sketch.serialize();
    const other = new CountMinSketch({ numHashes: 3, numBuckets: 8 });
    other.update('b');
    expect(() => sketch.update('a', -1)).toThrow(RangeError);
    expect(() => sketch.merge(other)).toThrow(RangeError);
    expect(sketch.serialize()).toEqual(image);
    expect(CountMinSketch.deserialize(image).getEstimate('a')).toBe(-Number.MAX_SAFE_INTEGER);
    expect(other.getTotalWeight()).toBe(1);
  });

  it('validates Count-Min floating weights and serialized counters', () => {
    const options = { numHashes: 2, numBuckets: 8, weightType: 'float64' } as const;
    const sketch = new CountMinSketch(options);
    sketch.update('a', Number.MAX_VALUE);
    const image = sketch.serialize();
    const other = new CountMinSketch(options);
    other.update('b', Number.MAX_VALUE);
    expect(() => sketch.update('a', Number.MAX_VALUE)).toThrow(RangeError);
    expect(() => sketch.merge(other)).toThrow(RangeError);
    expect(sketch.serialize()).toEqual(image);
    expect(CountMinSketch.deserialize(image, { weightType: 'float64' }).getTotalWeight()).toBe(
      Number.MAX_VALUE,
    );
    for (const [offset, value] of [
      [16, Infinity],
      [16, NaN],
      [16, -1],
      [24, Infinity],
      [24, NaN],
    ]) {
      const bad = image.slice();
      new DataView(bad.buffer).setFloat64(offset!, value!, true);
      expect(() => CountMinSketch.deserialize(bad, { weightType: 'float64' })).toThrow(SketchFormatError);
    }
  });

  it('rejects the unsafe negative int64 boundary in Count-Min images', () => {
    const sketch = new CountMinSketch({ numHashes: 1, numBuckets: 3 });
    sketch.update('a');
    const image = sketch.serialize();
    new DataView(image.buffer).setBigInt64(24, -(1n << 53n), true);
    expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
    new DataView(image.buffer).setBigInt64(24, 2n, true);
    expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
  });

  it('reads unaligned Node buffers for both Count-Min weight types', () => {
    for (const weightType of ['int64', 'float64'] as const) {
      const sketch = new CountMinSketch({ numHashes: 2, numBuckets: 8, weightType });
      sketch.update('a', weightType === 'int64' ? 3 : 0.25);
      const image = sketch.serialize();
      const buffer = Buffer.alloc(image.length + 1);
      buffer.set(image, 1);
      const copy = CountMinSketch.deserialize(buffer.subarray(1), { weightType });
      expect(copy.serialize()).toEqual(image);
    }
  });

  it('keeps frequent-item updates and merges atomic for both weight types', () => {
    for (const weightType of ['uint64', 'float64'] as const) {
      const limit = weightType === 'uint64' ? Number.MAX_SAFE_INTEGER : Number.MAX_VALUE;
      const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 3, weightType });
      const other = new FrequentItemsSketch<string>({ lgMaxMapSize: 3, weightType });
      sketch.update('a', limit);
      other.update('b', limit);
      const image = sketch.serialize(strings);
      const increment = weightType === 'uint64' ? 1 : limit;
      expect(() => sketch.update('a', increment)).toThrow(RangeError);
      expect(() => sketch.merge(other)).toThrow(RangeError);
      expect(sketch.serialize(strings)).toEqual(image);
      expect(FrequentItemsSketch.deserialize(image, { serde: strings, weightType }).getTotalWeight()).toBe(
        limit,
      );
    }
  });

  it('keeps frequent-long updates and merges atomic at the safe integer limit', () => {
    const sketch = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    const other = new FrequentLongsSketch({ lgMaxMapSize: 3 });
    sketch.update(1n, Number.MAX_SAFE_INTEGER);
    other.update(2n);
    const image = sketch.serialize();
    expect(() => sketch.update(1n)).toThrow(RangeError);
    expect(() => sketch.merge(other)).toThrow(RangeError);
    expect(() => sketch.merge(sketch)).toThrow(RangeError);
    expect(sketch.serialize()).toEqual(image);
    expect(FrequentLongsSketch.deserialize(image).getTotalWeight()).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('rejects frequent-item images whose totals disagree with their counters', () => {
    for (const weightType of ['uint64', 'float64'] as const) {
      const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 3, weightType });
      sketch.update('a');
      const image = sketch.serialize(strings);
      const view = new DataView(image.buffer);
      if (weightType === 'uint64') view.setBigUint64(16, BigInt(Number.MAX_SAFE_INTEGER), true);
      else view.setFloat64(16, Number.MAX_VALUE, true);
      expect(() => FrequentItemsSketch.deserialize(image, { serde: strings, weightType })).toThrow(
        SketchFormatError,
      );
    }
  });

  it('keeps a frequent-item merge unchanged when intermediate weights overflow', () => {
    const weight = Number.MAX_VALUE * 0.06;
    const options = { lgMaxMapSize: 5, weightType: 'float64' } as const;
    const first = new FrequentItemsSketch<string>(options);
    const second = new FrequentItemsSketch<string>(options);
    first.update('a', weight);
    second.update('c', weight);
    second.update('b', Number.MAX_VALUE - weight - weight);
    const image = first.serialize(strings);
    expect(() => first.merge(second)).toThrow(RangeError);
    expect(first.serialize(strings)).toEqual(image);
  });

  it('reads finite frequent-item totals when counter order would overflow', () => {
    const max = Number.MAX_VALUE;
    const a = max * 0.03;
    const b = max * 0.26;
    const sketch = new FrequentItemsSketch<string>({ lgMaxMapSize: 5, weightType: 'float64' });
    sketch.update('a', a);
    sketch.update('b', b);
    sketch.update('c', max - a - b);
    const copy = FrequentItemsSketch.deserialize(sketch.serialize(strings), {
      serde: strings,
      weightType: 'float64',
    });
    expect(copy.getTotalWeight()).toBe(sketch.getTotalWeight());
    expect(copy.getEstimate('c')).toBe(sketch.getEstimate('c'));
    copy.update('d', 1);
  });

  it('round-trips EBPPS with fractional weights and continues updating', () => {
    const sketch = new EbppsSketch<string>({ k: 3, random: random() });
    sketch.update('a', 0.1);
    sketch.update('b', 0.2);
    const image = sketch.serialize(strings);
    const first = EbppsSketch.deserialize(image, { serde: strings, random: random() });
    const second = EbppsSketch.deserialize(image, { serde: strings, random: random() });
    expect(first.serialize(strings)).toEqual(image);
    for (const copy of [first, second]) {
      copy.update('c', 0.05);
      copy.merge(copy);
    }
    expect(first.getN()).toBe(6);
    expect(first.serialize(strings)).toEqual(second.serialize(strings));
    expect(EbppsSketch.deserialize(first.serialize(strings), { serde: strings }).getN()).toBe(6);
  });

  it('reads the fractional-weight image produced by Java and C++', () => {
    // Both references write this image for k = 3 and update('a', 0.25).
    const hex =
      '05011300030000000100000000000000000000000000d03f000000000000d03f0000000000001040000000000000f03f0100000061';
    const image = Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
    const sketch = EbppsSketch.deserialize(image, { serde: strings, random: random() });
    expect(sketch.getCumulativeWeight()).toBe(0.25);
    expect(sketch.serialize(strings)).toEqual(image);
    const built = new EbppsSketch<string>({ k: 3, random: random() });
    built.update('a', 0.25);
    expect(built.serialize(strings)).toEqual(image);
  });

  it('keeps EBPPS sample size consistent when small weights round away', () => {
    const sketch = new EbppsSketch<string>({ k: 1, random: random() });
    sketch.update('large', 1);
    for (let i = 0; i < 100; i++) sketch.update(String(i), 1e-30);
    expect(sketch.getC()).toBe(1);
    expect(sketch.getNumRetainedItems()).toBe(1);
    expect(sketch.getResult()).toHaveLength(1);
    const copy = EbppsSketch.deserialize(sketch.serialize(strings), { serde: strings, random: random() });
    expect(copy.getNumRetainedItems()).toBe(1);
    copy.update('next', 1);
    expect(copy.getNumRetainedItems()).toBe(1);
  });

  it('reduces the sample when an empty EBPPS sketch merges a larger k', () => {
    const small = new EbppsSketch<string>({ k: 1, random: random() });
    const large = new EbppsSketch<string>({ k: 4, random: random() });
    for (let i = 0; i < 8; i++) large.update(String(i));
    const original = large.serialize(strings);
    small.merge(large);
    expect(small.getK()).toBe(1);
    expect(small.getC()).toBeLessThanOrEqual(1);
    expect(small.getNumRetainedItems()).toBe(1);
    const copy = EbppsSketch.deserialize(small.serialize(strings), { serde: strings, random: random() });
    copy.update('next');
    expect(copy.getN()).toBe(9);
    expect(large.serialize(strings)).toEqual(original);
  });

  it('keeps EBPPS within k when floating-point addition rounds above it', () => {
    const sketch = new EbppsSketch<string>({ k: 1, random: random() });
    sketch.update('a', 0.1);
    sketch.update('b', 0.7);
    sketch.update('c', 7);
    expect(sketch.getC()).toBeLessThanOrEqual(1);
    expect(sketch.getNumRetainedItems()).toBe(1);
    expect(EbppsSketch.deserialize(sketch.serialize(strings), { serde: strings }).getK()).toBe(1);
  });

  it('keeps EBPPS samples valid when the random source returns zero', () => {
    const source = { nextDouble: () => 0 };
    const sketch = new EbppsSketch<string>({ k: 2, random: source });
    for (const weight of [0.1, 0.7, 7, 0.25, 1]) {
      sketch.update(String(weight), weight);
      expect(sketch.getNumRetainedItems()).toBe(Math.ceil(sketch.getC()));
      expect(
        EbppsSketch.deserialize(sketch.serialize(strings), { serde: strings, random: source }).getN(),
      ).toBe(sketch.getN());
    }
  });

  it('rejects unsupported EBPPS weights and overflowing merges before mutation', () => {
    const sketch = new EbppsSketch<string>({ k: 2, random: random() });
    expect(() => sketch.update('tiny', Number.MIN_VALUE)).toThrow(RangeError);
    expect(sketch.isEmpty()).toBe(true);
    sketch.update('a', Number.MAX_VALUE);
    const other = new EbppsSketch<string>({ k: 2, random: random() });
    other.update('b', Number.MAX_VALUE);
    const image = sketch.serialize(strings);
    expect(() => sketch.update('b', Number.MAX_VALUE)).toThrow(RangeError);
    expect(() => sketch.merge(other)).toThrow(RangeError);
    expect(sketch.serialize(strings)).toEqual(image);
    for (const rho of [0, -1, NaN, Infinity]) {
      const bad = image.slice();
      new DataView(bad.buffer).setFloat64(32, rho, true);
      expect(() => EbppsSketch.deserialize(bad, { serde: strings })).toThrow(SketchFormatError);
    }
    const badC = image.slice();
    new DataView(badC.buffer).setFloat64(40, 0.5, true);
    expect(() => EbppsSketch.deserialize(badC, { serde: strings })).toThrow(SketchFormatError);
  });

  it('keeps VarOpt updates and unions atomic, including after deserialization', () => {
    const sketch = new VarOptSketch<string>({ k: 1, random: random() });
    const other = new VarOptSketch<string>({ k: 1, random: random() });
    sketch.update('a', Number.MAX_VALUE);
    other.update('b', Number.MAX_VALUE);
    const image = sketch.serialize(strings);
    const copy = VarOptSketch.deserialize(image, { serde: strings, random: random() });
    expect(() => copy.update('b', Number.MAX_VALUE)).toThrow(RangeError);
    expect(copy.serialize(strings)).toEqual(image);
    const union = new VarOptUnion<string>({ maxK: 1, random: random() });
    union.update(sketch);
    const unionImage = union.serialize(strings);
    expect(() => union.update(other)).toThrow(RangeError);
    expect(union.serialize(strings)).toEqual(unionImage);
    expect(union.getN()).toBe(1);
    expect(union.getResult().getN()).toBe(1);
  });

  it('keeps a VarOpt union unchanged when intermediate weights overflow', () => {
    const weight = Number.MAX_VALUE * 0.06;
    const first = new VarOptSketch<string>({ k: 3, random: random() });
    first.update('a', weight);
    const second = new VarOptSketch<string>({ k: 3, random: random() });
    second.update('b', weight);
    second.update('c', Number.MAX_VALUE - weight - weight);
    const union = new VarOptUnion<string>({ maxK: 3, random: random() });
    union.update(first);
    const image = union.serialize(strings);
    expect(() => union.update(second)).toThrow(RangeError);
    expect(union.serialize(strings)).toEqual(image);
    expect(union.getN()).toBe(1);
  });

  it('keeps VarOpt weights finite near the floating-point limit', () => {
    const max = Number.MAX_VALUE;
    for (const [a, b] of [
      [0.06, 0.51],
      [0.11, 0.47],
    ]) {
      const sketch = new VarOptSketch<string>({ k: 2, random: { nextDouble: () => 0.5 } });
      const first = max * a!;
      const second = max * b!;
      sketch.update('a', first);
      sketch.update('b', second);
      const before = sketch.serialize(strings);
      try {
        sketch.update('c', max - first - second);
      } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        expect(sketch.serialize(strings)).toEqual(before);
        continue;
      }
      expect(Number.isFinite(sketch.getTau())).toBe(true);
      expect(VarOptSketch.deserialize(sketch.serialize(strings), { serde: strings }).getN()).toBe(3);
    }
  });

  it('keeps VarOpt subset estimates finite when summation order changes', () => {
    const max = Number.MAX_VALUE;
    const sketch = new VarOptSketch<number>({ k: 7, random: { nextDouble: () => 0.5 } });
    let total = 0;
    for (const [index, percent] of [7, 4, 6, 1, 3, 4, 8, 4, 6].entries()) {
      const weight = max * (percent / 100);
      sketch.update(index, weight);
      total += weight;
    }
    sketch.update(100, max - total);
    const result = sketch.estimateSubsetSum(() => true);
    expect(Object.values(result).every(Number.isFinite)).toBe(true);
    expect(result.totalSketchWeight).toBe(max);
  });
});
