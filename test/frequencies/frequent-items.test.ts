/* Unit tests ported from datasketches-cpp fi/test/frequent_items_sketch_test.cpp,
 * frequent_items_sketch_custom_type_test.cpp and reverse_purge_hash_map_test.cpp. */
import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, SketchFormatError } from '../../src/common/byte-io';
import { Xoshiro128Random } from '../../src/common/random';
import { Int64NumberSerDe, Int64SerDe, StringSerDe, type SerDe } from '../../src/common/serde';
import { FrequentItemsErrorType, FrequentItemsSketch } from '../../src/frequencies/frequent-items-sketch';
import {
  cppDoubleHasher,
  cppInt64Hasher,
  cppStringHasher,
  defaultItemHasher,
  type FrequentItemsHasher,
} from '../../src/frequencies/item-hashers';
import { ReversePurgeHashMap, selectKth } from '../../src/frequencies/reverse-purge-hash-map';

const NFP = FrequentItemsErrorType.NO_FALSE_POSITIVES;
const NFN = FrequentItemsErrorType.NO_FALSE_NEGATIVES;
const ints = new Int64NumberSerDe();

describe('FrequentItemsSketch basics', () => {
  it('rejects invalid sizes', () => {
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 2 })).toThrow(RangeError); // start 3 > max 2
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 31 })).toThrow(RangeError);
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 4, lgStartMapSize: 5 })).toThrow(RangeError);
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 4, lgStartMapSize: -1 })).toThrow(
      RangeError,
    );
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 4.5 })).toThrow(RangeError);
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 4, weightType: 'x' as never })).toThrow(
      RangeError,
    );
    expect(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 4, hasher: {} as never })).toThrow(
      TypeError,
    );
    // sizes below the minimum are raised to 3 when consistent, as in C++
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 2, lgStartMapSize: 2 });
    expect(s.getLgMaxMapSize()).toBe(3);
    expect(s.getLgCurMapSize()).toBe(3);
    expect(FrequentItemsSketch.LG_MIN_MAP_SIZE).toBe(3);
  });

  it('empty', () => {
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    expect(s.isEmpty()).toBe(true);
    expect(s.getNumActiveItems()).toBe(0);
    expect(s.getTotalWeight()).toBe(0);
    expect(s.getEstimate(1)).toBe(0);
    expect(s.getFrequentItems(NFP)).toEqual([]);
    expect(s.getSerializedSizeBytes(ints)).toBe(8);
  });

  it('one item', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 3 });
    s.update('a');
    expect(s.isEmpty()).toBe(false);
    expect(s.getNumActiveItems()).toBe(1);
    expect(s.getTotalWeight()).toBe(1);
    expect(s.getEstimate('a')).toBe(1);
    expect(s.getLowerBound('a')).toBe(1);
    expect(s.getUpperBound('a')).toBe(1);
  });

  it('several items, no resize, no purge', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 3 });
    for (const x of ['a', 'b', 'c', 'd', 'b', 'c', 'b']) s.update(x);
    expect(s.getTotalWeight()).toBe(7);
    expect(s.getNumActiveItems()).toBe(4);
    expect(s.getEstimate('a')).toBe(1);
    expect(s.getEstimate('b')).toBe(3);
    expect(s.getEstimate('c')).toBe(2);
    expect(s.getEstimate('d')).toBe(1);
    expect(s.getMaximumError()).toBe(0);
  });

  it('several items, with resize, no purge', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 4 });
    for (const x of 'abcdbcbefghijkl') s.update(x);
    expect(s.getTotalWeight()).toBe(15);
    expect(s.getNumActiveItems()).toBe(12);
    expect(s.getLgCurMapSize()).toBe(4);
    expect(s.getEstimate('a')).toBe(1);
    expect(s.getEstimate('b')).toBe(3);
    expect(s.getEstimate('c')).toBe(2);
    expect(s.getEstimate('d')).toBe(1);
    expect(s.getMaximumError()).toBe(0);
  });

  it('estimation mode', () => {
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    s.update(1, 10);
    for (let i = 2; i <= 6; i++) s.update(i);
    s.update(7, 15);
    for (let i = 8; i <= 12; i++) s.update(i);
    expect(s.getMaximumError()).toBeGreaterThan(0);
    expect(s.getTotalWeight()).toBe(35);
    const items = s.getFrequentItems(NFP);
    expect(items.length).toBe(2);
    expect(items[0]!.item).toBe(7);
    expect(items[0]!.estimate).toBe(15);
    expect(items[1]!.item).toBe(1);
    expect(items[1]!.estimate).toBe(10);
    const nfn = s.getFrequentItems(NFN);
    expect(nfn.length).toBeGreaterThanOrEqual(2);
    expect(nfn.length).toBeLessThanOrEqual(12);
    for (const r of nfn) expect(r.upperBound).toBe(r.lowerBound + s.getMaximumError());
  });

  it('a purge that clears all counters leaves a non-empty sketch', () => {
    const s = new FrequentItemsSketch<bigint>({ lgMaxMapSize: 8 });
    for (let i = 0n; i < 193n; i++) s.update(i);
    expect(s.getNumActiveItems()).toBe(0);
    expect(s.isEmpty()).toBe(false);
    expect(s.getTotalWeight()).toBe(193);
    expect(s.getMaximumError()).toBe(1);

    const serde = new Int64SerDe();
    const bytes = s.serialize(serde);
    expect(bytes.length).toBe(32);
    expect(bytes[0]).toBe(4);
    expect(bytes[5]).toBe(0);
    const s2 = FrequentItemsSketch.deserialize(bytes, { serde });
    expect(s2.isEmpty()).toBe(false);
    expect(s2.getNumActiveItems()).toBe(0);
    expect(s2.getTotalWeight()).toBe(193);
    expect(s2.getMaximumError()).toBe(1);

    const s3 = new FrequentItemsSketch<bigint>({ lgMaxMapSize: 8 });
    s3.update(999999n);
    s3.merge(s);
    expect(s3.getTotalWeight()).toBe(194);
    expect(s3.getMaximumError()).toBe(1);
  });

  it('reset', () => {
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 8 });
    for (let i = 0; i < 1000; i++) s.update(i % 300, (i % 7) + 1);
    expect(s.isEmpty()).toBe(false);
    expect(s.getMaximumError()).toBeGreaterThan(0);
    const eps = s.getEpsilon();
    s.reset();
    expect(s.isEmpty()).toBe(true);
    expect(s.getNumActiveItems()).toBe(0);
    expect(s.getTotalWeight()).toBe(0);
    expect(s.getMaximumError()).toBe(0);
    expect(s.getEpsilon()).toBe(eps);
    expect(s.getSerializedSizeBytes(ints)).toBe(8);
    const fresh = new FrequentItemsSketch<number>({ lgMaxMapSize: 8 });
    for (let i = 0; i < 193; i++) {
      s.update(i);
      fresh.update(i);
    }
    expect(s.serialize(ints)).toEqual(fresh.serialize(ints));
  });

  it('weights', () => {
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    expect(() => s.update(1, -1)).toThrow(RangeError);
    expect(() => s.update(1, 0.5)).toThrow(RangeError);
    expect(() => s.update(1, NaN)).toThrow(RangeError);
    s.update(1, 0); // no-op
    expect(s.isEmpty()).toBe(true);
    const f = new FrequentItemsSketch<number>({ lgMaxMapSize: 3, weightType: 'float64' });
    f.update(1, 0.25);
    f.update(1, 0.5);
    expect(f.getEstimate(1)).toBe(0.75);
    expect(() => f.update(1, -0.5)).toThrow('weight must be non-negative');
    expect(() => f.update(1, NaN)).toThrow('weight must be a valid number');
    expect(() => f.update(1, Infinity)).toThrow('weight must be finite');
    expect(f.getWeightType()).toBe('float64');
  });

  it('epsilon and a priori error', () => {
    expect(FrequentItemsSketch.getEpsilon(10)).toBe(3.5 / 1024);
    expect(FrequentItemsSketch.getAprioriError(10, 10000)).toBe((3.5 / 1024) * 10000);
    expect(new FrequentItemsSketch<number>({ lgMaxMapSize: 10 }).getEpsilon()).toBe(3.5 / 1024);
  });

  it('rejects an invalid error type', () => {
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    expect(() => s.getFrequentItems(5 as never)).toThrow(RangeError);
  });

  it('thresholds follow C++: strictly greater than', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 4 });
    s.update('a', 5);
    s.update('b', 3);
    s.update('c', 3);
    expect(s.getFrequentItems(NFP, 3).map((r) => r.item)).toEqual(['a']);
    expect(s.getFrequentItems(NFP, 2).length).toBe(3);
    expect(s.getFrequentItems(NFN, 5)).toEqual([]);
  });
});

describe('FrequentItemsSketch merge', () => {
  it('exact mode', () => {
    const s1 = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    for (const x of [1, 2, 3, 4]) s1.update(x);
    const s2 = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    for (const x of [2, 3, 2]) s2.update(x);
    s1.merge(s2);
    expect(s1.getTotalWeight()).toBe(7);
    expect(s1.getNumActiveItems()).toBe(4);
    expect([1, 2, 3, 4].map((x) => s1.getEstimate(x))).toEqual([1, 3, 2, 1]);
    expect(s1.getMaximumError()).toBe(0);
  });

  it('estimation mode', () => {
    const s1 = new FrequentItemsSketch<number>({ lgMaxMapSize: 4 });
    s1.update(1, 9);
    for (let i = 2; i <= 14; i++) s1.update(i);
    expect(s1.getMaximumError()).toBeGreaterThan(0);
    const s2 = new FrequentItemsSketch<number>({ lgMaxMapSize: 4 });
    for (let i = 8; i <= 20; i++) s2.update(i);
    s2.update(21, 11);
    expect(s2.getMaximumError()).toBeGreaterThan(0);
    s1.merge(s2);
    expect(s1.getTotalWeight()).toBe(46);
    expect(s1.getNumActiveItems()).toBeGreaterThanOrEqual(2);
    const items = s1.getFrequentItems(NFP, 2);
    expect(items.length).toBe(2);
    expect(items[0]!.item).toBe(21);
    expect(items[0]!.estimate).toBeGreaterThanOrEqual(11);
    expect(items[1]!.item).toBe(1);
    expect(items[1]!.estimate).toBeGreaterThanOrEqual(9);
  });

  it('merging an empty sketch, with itself, and mismatched weight types', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 5 });
    s.update('x', 3);
    s.merge(new FrequentItemsSketch<string>({ lgMaxMapSize: 3 }));
    expect(s.getTotalWeight()).toBe(3);
    s.merge(s);
    expect(s.getTotalWeight()).toBe(6);
    expect(s.getEstimate('x')).toBe(6);
    const f = new FrequentItemsSketch<string>({ lgMaxMapSize: 5, weightType: 'float64' });
    expect(() => s.merge(f)).toThrow(Error);
  });

  it('doubles each colliding counter and the purge offset once on self-merge', () => {
    // At the larger scale the merged total also requires staging the destination.
    for (const scale of [1, 2 ** 1018]) {
      const sketch = new FrequentItemsSketch<number>({
        lgMaxMapSize: 3,
        weightType: 'float64',
        hasher: { hash: () => 1, equals: (a, b) => a === b },
      });
      for (let i = 1; i <= 7; i++) sketch.update(i, i * scale);
      sketch.merge(sketch);
      expect(sketch.getTotalWeight()).toBe(56 * scale);
      expect(sketch.getMaximumError()).toBe(8 * scale);
      expect(sketch.getNumActiveItems()).toBe(3);
      for (let i = 5; i <= 7; i++) expect(sketch.getEstimate(i)).toBe(2 * i * scale);
    }
  });

  it('error bounds hold for a skewed stream and after merges', () => {
    const rnd = new Xoshiro128Random(42);
    const truth = new Map<number, number>();
    const parts = [0, 1, 2].map(() => new FrequentItemsSketch<number>({ lgMaxMapSize: 6 }));
    for (let i = 0; i < 30000; i++) {
      const item = Math.floor(Math.pow(rnd.nextDouble(), 4) * 5000);
      const w = 1 + Math.floor(rnd.nextDouble() * 3);
      parts[i % 3]!.update(item, w);
      truth.set(item, (truth.get(item) ?? 0) + w);
    }
    const all = new FrequentItemsSketch<number>({ lgMaxMapSize: 6 });
    for (const p of parts) all.merge(p);
    const total = [...truth.values()].reduce((a, b) => a + b, 0);
    expect(all.getTotalWeight()).toBe(total);
    for (const s of [...parts, all]) {
      expect(s.getMaximumError()).toBeLessThanOrEqual(s.getEpsilon() * s.getTotalWeight() * 2);
    }
    for (const [item, f] of truth) {
      expect(all.getLowerBound(item)).toBeLessThanOrEqual(f);
      expect(all.getUpperBound(item)).toBeGreaterThanOrEqual(f);
    }
    // no false positives / negatives against the true weights
    const threshold = all.getMaximumError();
    for (const r of all.getFrequentItems(NFP))
      expect(truth.get(r.item as number)!).toBeGreaterThan(threshold);
    const nfn = new Set(all.getFrequentItems(NFN).map((r) => r.item));
    for (const [item, f] of truth) if (f > 2 * threshold) expect(nfn.has(item)).toBe(true);
  });
});

describe('FrequentItemsSketch serialization', () => {
  it('keeps weights paired with colliding keys in filtered queries and serialized batches', () => {
    const hasher = { hash: () => 1, equals: (a: string, b: string) => a === b };
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 5, hasher, weightType: 'float64' });
    const serde = new StringSerDe();
    for (let i = 1; i <= 20; i++) s.update('x'.repeat(i), i / 2);
    const bytes = s.serialize(serde);
    expect(bytes.length).toBe(s.getSerializedSizeBytes(serde));
    const restored = FrequentItemsSketch.deserialize(bytes, { serde, hasher, weightType: 'float64' });
    for (const sketch of [s, restored]) {
      expect(sketch.getFrequentItems(NFP, 9).map((r) => [r.item, r.estimate])).toEqual([
        ['x'.repeat(20), 10],
        ['x'.repeat(19), 9.5],
      ]);
      for (let i = 1; i <= 20; i++) expect(sketch.getEstimate('x'.repeat(i))).toBe(i / 2);
    }
  });

  it('int64 round trips, as bigint and as number', () => {
    const s = new FrequentItemsSketch<bigint>({ lgMaxMapSize: 3 });
    for (let i = 1n; i <= 5n; i++) s.update(i, Number(i));
    const serde = new Int64SerDe();
    const d = FrequentItemsSketch.deserialize(s.serialize(serde), { serde });
    expect(d.getTotalWeight()).toBe(15);
    expect(d.getNumActiveItems()).toBe(5);
    for (let i = 1n; i <= 5n; i++) expect(d.getEstimate(i)).toBe(Number(i));
    const n = FrequentItemsSketch.deserialize(s.serialize(serde), { serde: ints });
    expect(n.getEstimate(3)).toBe(3);
    // bigints and numbers hash alike, so both read the image into the same layout (which may
    // differ from the original: items are re-inserted in serialized order, as in C++)
    expect(n.serialize(ints)).toEqual(d.serialize(serde));
  });

  it('string round trips, ASCII and UTF-8', () => {
    for (const words of [
      ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', 'cccccccccccccccc', 'dddddddddddddddd', 'eeeeeeeeeeeeeeee'],
      ['абвгд', 'еёжзи', 'йклмн', 'опрст', 'уфхцч'],
    ]) {
      const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 3 });
      words.forEach((w, i) => s.update(w, i + 1));
      const serde = new StringSerDe();
      const bytes = s.serialize(serde);
      expect(bytes.length).toBe(s.getSerializedSizeBytes(serde));
      const d = FrequentItemsSketch.deserialize(bytes, { serde });
      expect(d.getTotalWeight()).toBe(15);
      expect(d.getNumActiveItems()).toBe(5);
      words.forEach((w, i) => expect(d.getEstimate(w)).toBe(i + 1));
      expect(FrequentItemsSketch.deserialize(d.serialize(serde), { serde }).getTotalWeight()).toBe(15);
    }
  });

  it('float64 weights round trip', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 3, weightType: 'float64' });
    s.update('a', 0.5);
    s.update('b', 1.25);
    const serde = new StringSerDe();
    const d = FrequentItemsSketch.deserialize(s.serialize(serde), { serde, weightType: 'float64' });
    expect(d.getEstimate('a')).toBe(0.5);
    expect(d.getEstimate('b')).toBe(1.25);
    expect(d.getTotalWeight()).toBe(1.75);
  });

  it('accepts either legacy empty flag', () => {
    const bytes = new FrequentItemsSketch<number>({ lgMaxMapSize: 8 }).serialize(ints);
    expect(bytes.length).toBe(8);
    expect(bytes[5]).toBe(5);
    for (const flags of [1, 4, 5]) {
      bytes[5] = flags;
      const d = FrequentItemsSketch.deserialize(bytes, { serde: ints });
      expect(d.isEmpty()).toBe(true);
      expect(d.getLgMaxMapSize()).toBe(8);
    }
  });

  it('rejects corrupt preambles', () => {
    const empty = new FrequentItemsSketch<number>({ lgMaxMapSize: 8 });
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 8 });
    s.update(1);
    const bad = (sk: FrequentItemsSketch<number>, f: (b: Uint8Array) => void): (() => unknown) => {
      const b = sk.serialize(ints);
      f(b);
      return () => FrequentItemsSketch.deserialize(b, { serde: ints });
    };
    expect(bad(s, (b) => (b[0] = 2))).toThrow(SketchFormatError);
    expect(bad(empty, (b) => (b[5] = 0))).toThrow(SketchFormatError);
    expect(bad(s, (b) => (b[5] = 5))).toThrow(SketchFormatError);
    expect(bad(s, (b) => b.fill(0, 16, 24))).toThrow(SketchFormatError); // zero total weight
    expect(bad(s, (b) => (b[1] = 2))).toThrow(SketchFormatError);
    expect(bad(s, (b) => (b[2] = 11))).toThrow(SketchFormatError);
    expect(bad(s, (b) => (b[4] = 9))).toThrow(SketchFormatError); // lg cur > lg max
    expect(bad(s, (b) => (b[4] = 2))).toThrow(SketchFormatError); // lg cur < 3
    expect(bad(s, (b) => ((b[3] = 40), (b[4] = 3)))).toThrow(SketchFormatError);
    expect(bad(s, (b) => (b[8] = 7))).toThrow(SketchFormatError); // more items than the map holds
    expect(bad(s, (b) => (b[23] = 0x40))).toThrow(SketchFormatError); // total weight beyond 2^53
  });

  it('rejects invalid item weights in float64 images', () => {
    const sketch = new FrequentItemsSketch<number>({ lgMaxMapSize: 3, weightType: 'float64' });
    sketch.update(1, 2.5);
    const bytes = sketch.serialize(ints);
    new DataView(bytes.buffer, bytes.byteOffset).setFloat64(32, -1, true);
    expect(() => FrequentItemsSketch.deserialize(bytes, { serde: ints, weightType: 'float64' })).toThrow(
      /invalid weight -1/,
    );
  });

  it('converts malformed-image hasher errors and preserves type errors', () => {
    const sketch = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    sketch.update(1);
    const bytes = sketch.serialize(ints);
    const makeHasher = (error: Error): FrequentItemsHasher<number> => ({
      hash: () => {
        throw error;
      },
      equals: (a, b) => a === b,
    });
    expect(() =>
      FrequentItemsSketch.deserialize(bytes, {
        serde: ints,
        hasher: makeHasher(new Error('hash failed')),
      }),
    ).toThrow(/Possible corruption: hash failed/);
    expect(() =>
      FrequentItemsSketch.deserialize(bytes, {
        serde: ints,
        hasher: makeHasher(new TypeError('bad item type')),
      }),
    ).toThrow('bad item type');
  });

  it('rejects truncated images', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 3 });
    s.update('a');
    const serde = new StringSerDe();
    const bytes = s.serialize(serde);
    for (let len = 0; len < bytes.length; len++) {
      expect(() => FrequentItemsSketch.deserialize(bytes.subarray(0, len), { serde })).toThrow(
        SketchFormatError,
      );
    }
    const t = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    t.update(1);
    const tb = t.serialize(ints);
    expect(() => FrequentItemsSketch.deserialize(tb.subarray(0, tb.length - 1), { serde: ints })).toThrow(
      SketchFormatError,
    );
  });

  it('a serde that throws propagates the error', () => {
    const throwing: SerDe<number> = {
      serialize(): void {
        throw new Error('serialize failed');
      },
      deserialize(): number[] {
        throw new Error('deserialize failed');
      },
      sizeOfItem: () => 8,
    };
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 3 });
    for (let i = 0; i < 10; i++) s.update(i);
    expect(() => s.serialize(throwing)).toThrow('serialize failed');
    expect(() => FrequentItemsSketch.deserialize(s.serialize(ints), { serde: throwing })).toThrow(
      'deserialize failed',
    );
  });

  it('toString', () => {
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 3 });
    s.update('a', 3);
    s.update('b');
    expect(s.toString(true)).toBe(
      '### Frequent items sketch summary:\n   lg cur map size  : 3\n   lg max map size  : 3\n' +
        '   num active items : 2\n   total weight     : 4\n   max error        : 0\n### End sketch summary\n' +
        '### Items in descending order by estimate\n   item, estimate, lower bound, upper bound\n' +
        '   a, 3, 3, 3\n   b, 1, 1, 1\n### End items\n',
    );
    expect(s.toString()).not.toContain('Items');
  });
});

/** A custom item type with its own hash, equality and SerDe (C++ test_type). */
class TestType {
  readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}
const testTypeHasher: FrequentItemsHasher<TestType> = {
  hash: (t) => t.value,
  equals: (a, b) => a.value === b.value,
};
const testTypeSerde: SerDe<TestType> = {
  serialize(out: ByteWriter, items: readonly TestType[]): void {
    for (const t of items) out.i32(t.value);
  },
  deserialize(input: ByteReader, count: number): TestType[] {
    const r: TestType[] = [];
    for (let i = 0; i < count; i++) r.push(new TestType(input.i32()));
    return r;
  },
  sizeOfItem: () => 4,
};

describe('FrequentItemsSketch with a custom type', () => {
  it('updates, queries and serializes', () => {
    const s = new FrequentItemsSketch<TestType>({
      lgMaxMapSize: 3,
      hasher: testTypeHasher,
      weightType: 'float64',
    });
    s.update(new TestType(1), 10);
    for (let i = 2; i <= 8; i++) s.update(new TestType(i));
    expect(s.getTotalWeight()).toBe(17);
    expect(s.getEstimate(new TestType(1))).toBe(10);
    const items = s.getFrequentItems(NFP);
    expect(items.length).toBe(1);
    expect(items[0]!.item.value).toBe(1);
    expect(items[0]!.estimate).toBe(10);
    const d = FrequentItemsSketch.deserialize(s.serialize(testTypeSerde), {
      serde: testTypeSerde,
      hasher: testTypeHasher,
      weightType: 'float64',
    });
    expect(d.getTotalWeight()).toBe(17);
    expect(d.getEstimate(new TestType(1))).toBe(10);
    expect(d.getNumActiveItems()).toBe(s.getNumActiveItems());
    expect(d.getMaximumError()).toBe(s.getMaximumError());
  });

  it('objects need a custom hasher', () => {
    const s = new FrequentItemsSketch<object>({ lgMaxMapSize: 3 });
    expect(() => s.update({})).toThrow(TypeError);
    expect(() => s.getEstimate(null as never)).toThrow(TypeError);
  });

  it('many purges keep the counts consistent', () => {
    const s = new FrequentItemsSketch<number>({ lgMaxMapSize: 5, lgStartMapSize: 5 });
    for (let i = 0; i < 100000; i++) s.update(i);
    expect(s.getTotalWeight()).toBe(100000);
    expect(s.getNumActiveItems()).toBeLessThanOrEqual(24);
  });
});

describe('item hashers', () => {
  it('reproduce libstdc++ std::hash (values from g++)', () => {
    const out = new Uint32Array(2);
    const h = (f: FrequentItemsHasher<never>, x: unknown): bigint => {
      f.hash64!(x as never, out);
      return (BigInt(out[1]!) << 32n) | BigInt(out[0]!);
    };
    expect(h(cppStringHasher, '')).toBe(6142509188972423790n);
    expect(h(cppStringHasher, 'a')).toBe(4993892634952068459n);
    expect(h(cppStringHasher, 'abcdefgh')).toBe(8664279048047335611n);
    expect(h(cppStringHasher, 'abcdefghi')).toBe(13036955925923793583n);
    expect(h(cppStringHasher, 'hello world, this is longer')).toBe(1952449512880774063n);
    expect(h(cppStringHasher, 'été')).toBe(13865135146258435707n);
    expect(h(cppDoubleHasher, 0)).toBe(0n);
    expect(h(cppDoubleHasher, -0)).toBe(0n);
    expect(h(cppDoubleHasher, 1)).toBe(8386164645967068059n);
    expect(h(cppDoubleHasher, -3.75)).toBe(9186050985383819976n);
    expect(h(cppInt64Hasher, -1)).toBe(0xffffffffffffffffn);
    expect(h(cppInt64Hasher, -1n)).toBe(0xffffffffffffffffn);
    expect(h(cppInt64Hasher, 2 ** 40)).toBe(2n ** 40n);
    expect(h(defaultItemHasher, 'a')).toBe(4993892634952068459n);
    expect(h(defaultItemHasher, 7)).toBe(7n);
    expect(h(defaultItemHasher, 7n)).toBe(7n);
    expect(h(defaultItemHasher, 2.5)).toBe(h(cppDoubleHasher, 2.5));
    expect(h(defaultItemHasher, true)).toBe(1n);
  });

  it('32-bit hash() fallbacks are consistent with equality', () => {
    const isInt32 = (v: number): boolean => v === (v | 0);
    expect(isInt32(cppStringHasher.hash('x'))).toBe(true);
    expect(isInt32(cppInt64Hasher.hash(2n ** 40n + 5n))).toBe(true);
    expect(cppInt64Hasher.hash(2n ** 40n + 5n)).toBe(5);
    expect(cppInt64Hasher.hash(1.5)).toBe(1);
    expect(isInt32(cppDoubleHasher.hash(2.5))).toBe(true);
    expect(isInt32(defaultItemHasher.hash('x'))).toBe(true);
    expect(defaultItemHasher.equals(NaN, NaN)).toBe(true);
    expect(defaultItemHasher.equals(0, -0)).toBe(true);
    expect(cppStringHasher.equals('a', 'b')).toBe(false);
    expect(cppStringHasher.hash('abc')).toBe(cppStringHasher.hash('abc'));
  });

  it('a hash-only hasher works (negative and large hash values)', () => {
    const h: FrequentItemsHasher<string> = {
      hash: (s) => (s.length % 2 === 0 ? -s.length * 1e12 : s.charCodeAt(0) | 0x80000000),
      equals: (a, b) => a === b,
    };
    const s = new FrequentItemsSketch<string>({ lgMaxMapSize: 4, hasher: h });
    for (const w of ['a', 'bb', 'ccc', 'dddd', 'bb', 'a', 'x', 'yy']) s.update(w);
    expect(s.getEstimate('a')).toBe(2);
    expect(s.getEstimate('bb')).toBe(2);
    expect(s.getEstimate('yy')).toBe(1);
  });
});

describe('ReversePurgeHashMap', () => {
  it('empty and one item', () => {
    const map = new ReversePurgeHashMap<number>(3, 3, cppInt64Hasher);
    expect(map.getNumActive()).toBe(0);
    expect(map.getLgCurSize()).toBe(3);
    expect(map.getCapacity()).toBe(6);
    map.adjustOrInsert(1, 1);
    expect(map.getNumActive()).toBe(1);
    expect(map.get(1)).toBe(1);
    expect(map.get(2)).toBe(0);
  });

  it('iterator visits every item once', () => {
    const map = new ReversePurgeHashMap<number>(3, 4, cppInt64Hasher);
    for (let i = 0; i < 11; i++) map.adjustOrInsert(i, 1); // fits with no purge
    let sum = 0;
    const seen = new Set<number>();
    for (const idx of map.activeIndices()) {
      sum += map.valueAt(idx);
      seen.add(map.keyAt(idx));
    }
    expect(sum).toBe(11);
    expect(seen.size).toBe(11);
  });

  it('selectKth finds order statistics', () => {
    const rnd = new Xoshiro128Random(1);
    for (const n of [1, 2, 3, 10, 101, 1024]) {
      const a = Float64Array.from({ length: n }, () => Math.floor(rnd.nextDouble() * 20));
      const sorted = Array.from(a).sort((x, y) => x - y);
      for (const k of [0, n >>> 1, n - 1]) expect(selectKth(a.slice(), n, k)).toBe(sorted[k]);
    }
  });
});

describe('FrequentItemsSketch allocation', () => {
  it('an empty image declaring a huge map allocates nothing until an item is inserted', () => {
    const image = new Uint8Array([1, 1, 10, 30, 30, 5, 0, 0]);
    const before = process.memoryUsage().arrayBuffers;
    const s = FrequentItemsSketch.deserialize(image, { serde: new StringSerDe() });
    expect(s.isEmpty()).toBe(true);
    expect(s.getLgCurMapSize()).toBe(30);
    expect(s.getEstimate('a')).toBe(0);
    expect(s.getFrequentItems(NFN)).toEqual([]);
    expect([...s]).toEqual([]);
    expect(s.serialize(new StringSerDe())).toEqual(image);
    const t = new FrequentItemsSketch<string>({ lgMaxMapSize: 4 });
    t.merge(s);
    expect(t.isEmpty()).toBe(true);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(64 * 1024 * 1024);
  });
});
