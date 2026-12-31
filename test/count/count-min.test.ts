/* Unit tests ported from datasketches-cpp count/test/count_min_test.cpp and count_min_v2_test.cpp
 * (the Count-Min format specification test vectors of datasketches-tck), and Java CountMinSketchTest. */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { DEFAULT_SEED } from '../../src/common/seed';
import { CountMinSketch, mod64 } from '../../src/count/count-min-sketch';

const nonZeroCounters = (s: CountMinSketch): number[] => {
  const out: number[] = [];
  let i = 0;
  for (const c of s) {
    if (c !== 0) out.push(i);
    i++;
  }
  return out;
};

const countersOf = (
  seed: bigint,
  numBuckets: number,
  item: number | bigint | string | Uint8Array,
): number[] => {
  const s = new CountMinSketch({ numHashes: 3, numBuckets, seed });
  s.update(item, 1);
  return nonZeroCounters(s);
};

const rows = (b0: number, b1: number, b2: number, numBuckets = 1000): number[] => [
  b0,
  numBuckets + b1,
  2 * numBuckets + b2,
];

describe('CountMinSketch construction', () => {
  it('rejects invalid parameters', () => {
    expect(() => new CountMinSketch({ numHashes: 5, numBuckets: 1 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 4, numBuckets: 268435456 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 0, numBuckets: 1000 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 128, numBuckets: 1000 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 255, numBuckets: 1000 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 2.5, numBuckets: 1000 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 2, numBuckets: 2 ** 31 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 2, numBuckets: 100, seed: 0.5 })).toThrow(RangeError);
    expect(() => new CountMinSketch({ numHashes: 2, numBuckets: 100, weightType: 'x' as never })).toThrow(
      RangeError,
    );
    expect(() => new CountMinSketch({ numHashes: 2, numBuckets: 100, serialVersion: 3 as never })).toThrow(
      RangeError,
    );
    expect(() => new CountMinSketch({ numHashes: 2, numBuckets: 100, legacyHashing: 'x' as never })).toThrow(
      RangeError,
    );
    // version 1 sketches may have up to 255 rows
    expect(new CountMinSketch({ numHashes: 255, numBuckets: 3, serialVersion: 1 }).getNumHashes()).toBe(255);
    expect(() => new CountMinSketch({ numHashes: 256, numBuckets: 3, serialVersion: 1 })).toThrow(RangeError);
  });

  it('init', () => {
    const c = new CountMinSketch({ numHashes: 3, numBuckets: 5, seed: 1234567 });
    expect(c.getNumHashes()).toBe(3);
    expect(c.getNumBuckets()).toBe(5);
    expect(c.getSeed()).toBe(1234567n);
    expect(c.isEmpty()).toBe(true);
    expect(c.getSerialVersion()).toBe(2);
    expect(c.getWeightType()).toBe('int64');
    expect([...c]).toEqual(new Array(15).fill(0));
    expect(new CountMinSketch({ numHashes: 3, numBuckets: 5 }).getSeed()).toBe(DEFAULT_SEED);
    expect(new CountMinSketch({ numHashes: 1, numBuckets: 127 }).getNumHashes()).toBe(1);
    expect(new CountMinSketch({ numHashes: 127, numBuckets: 1000 }).getNumHashes()).toBe(127);
  });

  it('parameter suggestions', () => {
    expect(() => CountMinSketch.suggestNumBuckets(-1)).toThrow('Relative error must be at least 0.');
    expect(CountMinSketch.suggestNumBuckets(0.2)).toBe(14);
    expect(CountMinSketch.suggestNumBuckets(0.1)).toBe(28);
    expect(CountMinSketch.suggestNumBuckets(0.05)).toBe(55);
    expect(CountMinSketch.suggestNumBuckets(0.01)).toBe(272);
    for (const [b, err] of [
      [14, 0.2],
      [28, 0.1],
      [55, 0.05],
      [272, 0.01],
    ] as const) {
      expect(new CountMinSketch({ numHashes: 3, numBuckets: b }).getRelativeError()).toBeLessThanOrEqual(err);
    }
    expect(() => CountMinSketch.suggestNumHashes(10)).toThrow(
      'Confidence must be between 0 and 1.0 (inclusive).',
    );
    expect(() => CountMinSketch.suggestNumHashes(-1)).toThrow(RangeError);
    expect(() => CountMinSketch.suggestNumHashes(NaN)).toThrow(RangeError);
    expect(CountMinSketch.suggestNumHashes(0.682689492)).toBe(2);
    expect(CountMinSketch.suggestNumHashes(0.954499736)).toBe(4);
    expect(CountMinSketch.suggestNumHashes(0.997300204)).toBe(6);
    expect(CountMinSketch.suggestNumHashes(1.0)).toBe(127);
    expect(CountMinSketch.suggestNumHashes(0.0)).toBe(1);
  });
});

describe('CountMinSketch updates and queries', () => {
  it('one item', () => {
    const c = new CountMinSketch({ numHashes: 3, numBuckets: 5, seed: 9223372036854775807n });
    expect(c.getEstimate('x')).toBe(0);
    c.update('x');
    expect(c.isEmpty()).toBe(false);
    expect(c.getEstimate('x')).toBe(1);
    c.update('x', 9);
    expect(c.getEstimate('x')).toBe(10);
    c.update('x', 10);
    expect(c.getEstimate('x')).toBe(20);
    expect(c.getTotalWeight()).toBe(20);
    expect(c.getEstimate('x')).toBeLessThanOrEqual(c.getUpperBound('x'));
    expect(c.getEstimate('x')).toBeGreaterThanOrEqual(c.getLowerBound('x'));
  });

  it('frequency cancellation', () => {
    const c = new CountMinSketch({ numHashes: 1, numBuckets: 6 }); // "x" and "y" are in different buckets
    c.update('x');
    c.update('y', -1);
    expect(c.getTotalWeight()).toBe(2);
    expect(c.getEstimate('x')).toBe(1);
    expect(c.getEstimate('y')).toBe(-1);
  });

  it('frequency estimates', () => {
    const n = 10;
    const c = new CountMinSketch({
      numHashes: CountMinSketch.suggestNumHashes(0.99),
      numBuckets: CountMinSketch.suggestNumBuckets(0.1),
    });
    for (let i = 0; i < n; i++) c.update(i, 2 ** (n - i));
    for (let i = 0; i < n; i++) {
      const est = c.getEstimate(i);
      expect(est).toBeGreaterThanOrEqual(2 ** (n - i));
      expect(est).toBeLessThanOrEqual(c.getUpperBound(i));
      expect(est).toBeGreaterThanOrEqual(c.getLowerBound(i));
    }
  });

  it('estimates stay within the error bound for a heavy-tailed stream', () => {
    const c = new CountMinSketch({ numHashes: 5, numBuckets: CountMinSketch.suggestNumBuckets(0.01) });
    const truth = new Map<number, number>();
    for (let i = 0; i < 20000; i++) {
      const item = Math.floor(1000 / (1 + (i % 997))) + (i % 13);
      c.update(item);
      truth.set(item, (truth.get(item) ?? 0) + 1);
    }
    let violations = 0;
    for (const [item, f] of truth) {
      const est = c.getEstimate(item);
      expect(est).toBeGreaterThanOrEqual(f);
      if (est > f + c.getRelativeError() * c.getTotalWeight()) violations++;
    }
    expect(violations).toBe(0);
  });

  it('test vectors of the specification: buckets (7.3)', () => {
    expect(countersOf(9001n, 1000, 1)).toEqual(rows(185, 898, 4));
    expect(countersOf(9001n, 1000, 1n)).toEqual(rows(185, 898, 4)); // the same 8 bytes
    expect(countersOf(9001n, 1000, 9)).toEqual(rows(490, 217, 440));
    expect(countersOf(9001n, 1000, -1)).toEqual(rows(256, 641, 308));
    expect(countersOf(9001n, 1000, 0xffffffffffffffffn)).toEqual(rows(256, 641, 308)); // == -1
    expect(countersOf(9001n, 1000, 0x8000000000000000n)).toEqual(rows(951, 0, 298));
    expect(countersOf(9001n, 1000, 'apple')).toEqual(rows(130, 747, 144));
    expect(countersOf(9001n, 1000, 'été')).toEqual(rows(806, 491, 163));
    expect(countersOf(9001n, 1000, new TextEncoder().encode('été'))).toEqual(rows(806, 491, 163));
    expect(countersOf(42n, 1000, 1)).toEqual(rows(468, 459, 696));
    expect(countersOf(42n, 1000, 9)).toEqual(rows(841, 428, 322));
  });

  it('test vectors of the specification: images (7.4)', () => {
    const sketch = new CountMinSketch({ numHashes: 2, numBuckets: 9, seed: 9001 });
    expect(sketch.getSerialVersion()).toBe(2);
    const emptyImage = [0x02, 0x02, 0x12, 0x01, 0, 0, 0, 0, 0x09, 0, 0, 0, 0x02, 0xcc, 0x93, 0x00];
    expect(Array.from(sketch.serialize())).toEqual(emptyImage);

    sketch.update(1, 10);
    sketch.update(9, 810);
    sketch.update('apple', 5);
    const image = new Uint8Array(168);
    image.set([0x02, 0x02, 0x12, 0x00, 0, 0, 0, 0, 0x09, 0, 0, 0, 0x02, 0xcc, 0x93, 0x00]);
    const view = new DataView(image.buffer);
    const put = (offset: number, v: number): void => view.setBigInt64(offset, BigInt(v), true);
    put(16, 825);
    put(24, 810);
    put(56, 5);
    put(72, 10);
    put(104, 5);
    put(112, 810);
    put(152, 10);
    const bytes = sketch.serialize();
    expect(bytes).toEqual(image);

    const read = CountMinSketch.deserialize(bytes, { seed: 9001 });
    expect(read.getSerialVersion()).toBe(2);
    expect(read.getEstimate(1)).toBe(10);
    expect(read.getEstimate(9)).toBe(810);
    expect(read.getEstimate('apple')).toBe(5);
  });

  it('empty items are ignored (4.4)', () => {
    const sketch = new CountMinSketch({ numHashes: 3, numBuckets: 1000 });
    sketch.update(new Uint8Array(0), 7);
    sketch.update('', 7);
    expect(sketch.isEmpty()).toBe(true);
    expect(sketch.getTotalWeight()).toBe(0);
    sketch.update(1, 1000);
    const bytes = sketch.serialize();
    sketch.update(new Uint8Array(0), 7);
    sketch.update('', 7);
    expect(sketch.serialize()).toEqual(bytes);
    expect(sketch.getEstimate(new Uint8Array(0))).toBe(0);
    expect(sketch.getLowerBound(new Uint8Array(0))).toBe(0);
    expect(sketch.getUpperBound(new Uint8Array(0))).toBe(0);
    expect(sketch.getEstimate('')).toBe(0);
    expect(sketch.getLowerBound('')).toBe(0);
    expect(sketch.getUpperBound('')).toBe(0);
    expect(sketch.getUpperBound(2)).toBe(0);
    expect(sketch.getLowerBound(2)).toBe(0);
  });

  it('validates weights and items', () => {
    const s = new CountMinSketch({ numHashes: 2, numBuckets: 10 });
    expect(() => s.update(1, 1.5)).toThrow(RangeError);
    expect(() => s.update(1, NaN)).toThrow(RangeError);
    expect(() => s.update(1, 2 ** 53)).toThrow(RangeError);
    expect(() => s.update({} as never)).toThrow(TypeError);
    expect(() => s.getEstimate(null as never)).toThrow(TypeError);
    expect(() => s.update(2n ** 64n)).toThrow(RangeError);
    const d = new CountMinSketch({ numHashes: 2, numBuckets: 10, weightType: 'float64' });
    d.update('a', 0.25);
    d.update('a', -0.5);
    expect(d.getTotalWeight()).toBe(0.75);
    expect(d.getEstimate('a')).toBe(-0.25);
    expect(() => d.update('a', Infinity)).toThrow(RangeError);
    expect(d.getUpperBound('a')).toBe(-0.25);
    expect(d.getLowerBound('a')).toBe(-0.25);
  });

  it('non-integral numbers hash as the 8 bytes of a canonical double', () => {
    const s = new CountMinSketch({ numHashes: 3, numBuckets: 1000 });
    s.update(1.5, 4);
    const bits = new Uint8Array(new Float64Array([1.5]).buffer);
    expect(s.getEstimate(bits)).toBe(4);
    s.update(NaN, 2);
    expect(s.getEstimate(NaN)).toBe(2);
    expect(s.getEstimate(new Uint8Array([0, 0, 0, 0, 0, 0, 0xf8, 0x7f]))).toBe(2);
    expect(s.getEstimate(-0)).toBe(s.getEstimate(0));
  });

  it('hashes safe integers outside the int32 range as 64-bit words', () => {
    const s = new CountMinSketch({ numHashes: 3, numBuckets: 1000 });
    s.update(2 ** 40, 3);
    s.update(-(2 ** 40), 2);
    expect(s.getEstimate(2 ** 40)).toBe(3);
    expect(s.getEstimate(-(2 ** 40))).toBe(2);
  });

  it('places the collision error below the estimate', () => {
    const s = new CountMinSketch({ numHashes: 3, numBuckets: 4 });
    for (let i = 0; i < 100; i++) s.update(i);
    const estimate = s.getEstimate(0);
    expect(estimate).toBeGreaterThan(1); // collisions, but key 0 occurred only once
    expect(s.getLowerBound(0)).toBe(0);
    expect(s.getUpperBound(0)).toBe(estimate);
  });

  it('truncates the error before subtraction only for integer weights', () => {
    const s = new CountMinSketch({ numHashes: 1, numBuckets: 3 });
    s.update('a', 10);
    expect(s.getLowerBound('a')).toBe(1); // 10 - trunc(10 * e / 3)
    expect(s.getUpperBound('a')).toBe(10);
    const d = new CountMinSketch({ numHashes: 5, numBuckets: 128, weightType: 'float64' });
    d.update('a', 10.5);
    expect(d.getLowerBound('a')).toBe(10.5 - d.getRelativeError() * 10.5);
    expect(d.getUpperBound('a')).toBe(10.5);
  });
});

describe('CountMinSketch merge', () => {
  it('rejects incompatible sketches', () => {
    const nBuckets = CountMinSketch.suggestNumBuckets(0.25);
    const nHashes = CountMinSketch.suggestNumHashes(0.9);
    const s = new CountMinSketch({ numHashes: nHashes, numBuckets: nBuckets, seed: 9082435234709287n });
    const others = [
      new CountMinSketch({ numHashes: nHashes + 1, numBuckets: nBuckets }),
      new CountMinSketch({ numHashes: nHashes, numBuckets: nBuckets + 1 }),
      new CountMinSketch({ numHashes: nHashes, numBuckets: nBuckets, seed: 1 }),
    ];
    expect(() => s.merge(s)).toThrow('Cannot merge a sketch with itself.');
    for (const o of others) expect(() => s.merge(o)).toThrow('Incompatible sketch configuration.');
    const f = new CountMinSketch({
      numHashes: nHashes,
      numBuckets: nBuckets,
      seed: 9082435234709287n,
      weightType: 'float64',
    });
    expect(() => s.merge(f)).toThrow(Error);
  });

  it('merges compatible sketches', () => {
    const nBuckets = CountMinSketch.suggestNumBuckets(0.25);
    const nHashes = CountMinSketch.suggestNumHashes(0.9);
    const s = new CountMinSketch({ numHashes: nHashes, numBuckets: nBuckets });
    const t = new CountMinSketch({ numHashes: s.getNumHashes(), numBuckets: s.getNumBuckets() });
    s.merge(t);
    expect(s.getTotalWeight()).toBe(0);
    const data = [2, 3, 5, 7];
    for (const d of data) {
      s.update(d);
      t.update(d);
    }
    s.merge(t);
    expect(s.getTotalWeight()).toBe(2 * t.getTotalWeight());
    for (const x of data) {
      expect(s.getEstimate(x)).toBeLessThanOrEqual(s.getUpperBound(x));
      expect(s.getEstimate(x)).toBeLessThanOrEqual(2);
      expect(s.getEstimate(x)).toBeGreaterThanOrEqual(2);
    }
  });

  it('version 1 and version 2 sketches cannot be merged', () => {
    const v1 = new CountMinSketch({ numHashes: 2, numBuckets: 5, serialVersion: 1 });
    const v2 = new CountMinSketch({ numHashes: 2, numBuckets: 5 });
    v2.update(1, 1);
    expect(() => v1.merge(v2)).toThrow(Error);
    expect(() => v2.merge(v1)).toThrow(Error);
    const v1java = new CountMinSketch({
      numHashes: 2,
      numBuckets: 5,
      serialVersion: 1,
      legacyHashing: 'java',
    });
    expect(() => v1.merge(v1java)).toThrow(Error);
    const other = new CountMinSketch({ numHashes: 2, numBuckets: 5, serialVersion: 1 });
    other.update('pear', 3);
    v1.merge(other);
    expect(v1.getEstimate('pear')).toBe(3);
    expect(v1.getSerialVersion()).toBe(1);
  });
});

describe('CountMinSketch serialization', () => {
  it('empty round trip', () => {
    const c = new CountMinSketch({ numHashes: 1, numBuckets: 5 });
    const bytes = c.serialize();
    expect(bytes.length).toBe(16);
    expect(c.getSerializedSizeBytes()).toBe(16);
    const d = CountMinSketch.deserialize(bytes);
    expect(d.getNumHashes()).toBe(1);
    expect(d.getNumBuckets()).toBe(5);
    expect(d.getSeed()).toBe(DEFAULT_SEED);
    expect(d.getEstimate(0)).toBe(0);
    expect(d.getTotalWeight()).toBe(0);
    expect([...d].every((x) => x === 0)).toBe(true);
    expect(() => CountMinSketch.deserialize(bytes, { seed: 9000 })).toThrow(/Incompatible seed hashes/);
    expect(() => CountMinSketch.deserialize(bytes, { seed: 9000 })).toThrow(SketchFormatError);
  });

  it('non-empty round trip', () => {
    const c = new CountMinSketch({ numHashes: 5, numBuckets: 64 });
    for (let i = 0; i < 10; i++) c.update(i, 10 * i * i);
    const bytes = c.serialize();
    expect(bytes.length).toBe(c.getSerializedSizeBytes());
    expect(() => CountMinSketch.deserialize(bytes, { seed: 9000 })).toThrow(SketchFormatError);
    const d = CountMinSketch.deserialize(bytes);
    expect(d.getTotalWeight()).toBe(c.getTotalWeight());
    expect([...d]).toEqual([...c]);
    for (let i = 0; i < 10; i++) expect(d.getEstimate(i)).toBe(c.getEstimate(i));
    expect(d.serialize()).toEqual(bytes);
  });

  it('round trips negative and large counters, as int64 and float64', () => {
    for (const weightType of ['int64', 'float64'] as const) {
      const c = new CountMinSketch({ numHashes: 2, numBuckets: 7, weightType });
      c.update('a', -(2 ** 51));
      c.update('b', 2 ** 51);
      c.update('c', -1);
      const d = CountMinSketch.deserialize(c.serialize(), { weightType });
      expect([...d]).toEqual([...c]);
      expect(d.getEstimate('a')).toBe(c.getEstimate('a'));
      expect(d.getTotalWeight()).toBe(2 ** 52 + 1);
    }
  });

  it('rejects truncated images', () => {
    const c = new CountMinSketch({ numHashes: 5, numBuckets: 64 });
    for (let i = 0; i < 10; i++) c.update(i, 10 * i * i);
    const bytes = c.serialize();
    for (let trim = 1; trim <= 24; trim++) {
      expect(() => CountMinSketch.deserialize(bytes.subarray(0, bytes.length - trim))).toThrow(
        SketchFormatError,
      );
    }
    for (let len = 0; len < 16; len++) {
      expect(() => CountMinSketch.deserialize(bytes.subarray(0, len))).toThrow(SketchFormatError);
    }
  });

  it('rejects overflowing dimensions', () => {
    const c = new CountMinSketch({ numHashes: 2, numBuckets: 64 });
    c.update(1);
    const bytes = c.serialize();
    new DataView(bytes.buffer).setUint32(8, 2 ** 31, true);
    expect(() => CountMinSketch.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('rejects images with 0 or more than 127 rows (version 2)', () => {
    const image = new CountMinSketch({ numHashes: 3, numBuckets: 1000 }).serialize();
    image[12] = 0;
    expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
    image[12] = 128;
    expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
  });

  it('rejects other serial versions and checks each header field', () => {
    for (const version of [0, 3, 255]) {
      const image = new CountMinSketch({ numHashes: 3, numBuckets: 1000 }).serialize();
      image[1] = version;
      expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
    }
    const sketch = new CountMinSketch({ numHashes: 3, numBuckets: 1000 });
    sketch.update(1);
    for (const [pre, ver, fam] of [
      [2, 0, 19],
      [2, 3, 17],
      [10, 2, 18],
      [3, 2, 18],
      [2, 2, 17],
    ]) {
      const image = sketch.serialize();
      image[0] = pre!;
      image[1] = ver!;
      image[2] = fam!;
      expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
    }
  });

  it('rejects int64 counters beyond 2^53', () => {
    const c = new CountMinSketch({ numHashes: 1, numBuckets: 3 });
    c.update(1);
    const bytes = c.serialize();
    new DataView(bytes.buffer).setBigInt64(24, 2n ** 60n, true);
    expect(() => CountMinSketch.deserialize(bytes)).toThrow(SketchFormatError);
  });

  it('version 1 images keep their hashing and are written back as version 1', () => {
    // written by the C++ library before version 2 (with a standard library other than
    // libstdc++, so only the structure is checked): numHashes 2, numBuckets 5, seed 9001
    const v1Image = new Uint8Array([
      0x02, 0x01, 0x12, 0x00, 0, 0, 0, 0, 0x05, 0, 0, 0, 0x02, 0xcc, 0x93, 0x00, 0x39, 0x03, 0, 0, 0, 0, 0, 0,
      0x0a, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x2a, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x05, 0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 0, 0x34, 0x03, 0, 0, 0, 0, 0, 0,
    ]);
    const v1 = CountMinSketch.deserialize(v1Image, { seed: 9001 });
    expect(v1.getSerialVersion()).toBe(1);
    expect(v1.getTotalWeight()).toBe(825);
    expect(v1.serialize()).toEqual(v1Image);
    v1.update('pear', 3);
    expect(v1.getEstimate('pear')).toBeGreaterThanOrEqual(3);
    expect(v1.getTotalWeight()).toBe(828);
    expect(v1.serialize()[1]).toBe(1);
    const otherV1 = CountMinSketch.deserialize(v1Image, { seed: 9001 });
    v1.merge(otherV1);
    expect(v1.getTotalWeight()).toBe(828 + 825);

    // the same updates with the libstdc++ row seeds give the layout written by Python 5.2
    const lib = new CountMinSketch({ numHashes: 2, numBuckets: 5, serialVersion: 1 });
    lib.update(1, 10);
    lib.update(9, 810);
    lib.update('apple', 5);
    expect([...lib]).toEqual([815, 0, 0, 10, 0, 0, 0, 0, 820, 5]);

    // version 1 images may have up to 255 rows; 0 is never valid
    const v1Empty = new Uint8Array([
      0x02, 0x01, 0x12, 0x01, 0, 0, 0, 0, 0x03, 0, 0, 0, 200, 0xcc, 0x93, 0x00,
    ]);
    const wide = CountMinSketch.deserialize(v1Empty);
    expect(wide.getSerialVersion()).toBe(1);
    expect(wide.getNumHashes()).toBe(200);
    v1Empty[12] = 0;
    expect(() => CountMinSketch.deserialize(v1Empty)).toThrow(SketchFormatError);
  });

  it('toString', () => {
    const c = new CountMinSketch({ numHashes: 2, numBuckets: 5 });
    c.update(1, 10);
    c.update(9, 810);
    c.update('apple', 5);
    expect(c.toString()).toBe(
      '### Count Min sketch summary:\n   num hashes     : 2\n   num buckets    : 5\n   capacity bins  : 10\n' +
        '   filled bins    : 3\n   pct filled     : 30%\n### End sketch summary\n',
    );
  });
});

describe('64-bit modular reduction', () => {
  it('is exact on both the small and the large path', () => {
    const values = [
      0n,
      1n,
      0xffffffffn,
      0x100000000n,
      0x7fffffffffffffffn,
      0xffffffffffffffffn,
      0x123456789abcdef0n,
    ];
    for (const m of [
      3,
      1000,
      1024,
      65537,
      67108864,
      67108865,
      536870909,
      2 ** 30 - 1,
      2 ** 30,
      2 ** 36 + 7,
    ]) {
      const t = 4294967296 % m;
      for (const v of values) {
        const hi = Number(v >> 32n);
        const lo = Number(v & 0xffffffffn);
        expect(mod64(hi, lo, m, t), `${v} mod ${m}`).toBe(Number(v % BigInt(m)));
      }
    }
  });
});

describe('CountMinSketch allocation (D13)', () => {
  const MiB = 1024 * 1024;
  const hex = (s: string): Uint8Array => new Uint8Array(s.split(/\s+/).map((b) => parseInt(b, 16)));
  const arrayBuffers = (): number => process.memoryUsage().arrayBuffers;

  it('an empty image declaring a huge table allocates no counters', () => {
    // 8388607 buckets x 127 hashes: 8.5 GB of counters if allocated eagerly
    const image = hex('02 01 12 01 00 00 00 00 ff ff 7f 00 7f cc 93 00');
    const before = arrayBuffers();
    const s = CountMinSketch.deserialize(image);
    expect(s.isEmpty()).toBe(true);
    expect(s.getNumBuckets()).toBe(8388607);
    expect(s.getNumHashes()).toBe(127);
    expect(s.getEstimate('a')).toBe(0);
    expect(s.getUpperBound('a')).toBe(0);
    expect(s.getLowerBound(7)).toBe(0);
    expect(s.toString()).toContain('capacity bins  : 1065353089');
    expect(s[Symbol.iterator]().next().value).toBe(0);
    expect(s.serialize()).toEqual(image); // byte-identical, still without counters
    const t = CountMinSketch.deserialize(image);
    t.merge(s); // two empty sketches: nothing to add
    expect(t.isEmpty()).toBe(true);
    expect(arrayBuffers() - before).toBeLessThan(64 * MiB);
  });

  it('validates zero-weight updates without allocating counters on update or merge', () => {
    for (const weightType of ['int64', 'float64'] as const) {
      const options = { numHashes: 2, numBuckets: 3, weightType };
      const source = new CountMinSketch(options);
      const target = new CountMinSketch(options);
      expect(() => source.update({} as never, 0)).toThrow(TypeError);
      expect(() => source.update(1n << 64n, 0)).toThrow(RangeError);
      source.update('x', 0);
      source.update(42, -0);
      target.merge(source);
      expect(source['counters']).toBeNull();
      expect(target['counters']).toBeNull();
      target.update('x', 3);
      expect(target.getEstimate('x')).toBe(3);
    }
  });

  it('a non-empty image is checked for its counters before they are allocated', () => {
    const image = hex('02 02 12 00 00 00 00 00 ff ff 7f 00 7f cc 93 00 01 00 00 00 00 00 00 00');
    const before = arrayBuffers();
    expect(() => CountMinSketch.deserialize(image)).toThrow(SketchFormatError);
    expect(arrayBuffers() - before).toBeLessThan(64 * MiB);
  });

  it('a sketch read from an empty image updates and merges like a new one', () => {
    const fresh = new CountMinSketch({ numHashes: 3, numBuckets: 50 });
    const read = CountMinSketch.deserialize(fresh.serialize());
    for (const s of [fresh, read]) {
      s.update('x', 3);
      s.update(5, 2);
    }
    expect(read.serialize()).toEqual(fresh.serialize());
    const empty = CountMinSketch.deserialize(
      new CountMinSketch({ numHashes: 3, numBuckets: 50 }).serialize(),
    );
    empty.merge(fresh);
    expect(empty.serialize()).toEqual(fresh.serialize());
    expect([...new CountMinSketch({ numHashes: 2, numBuckets: 3 })]).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
