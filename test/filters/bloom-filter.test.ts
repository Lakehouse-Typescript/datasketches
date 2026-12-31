/* Unit tests ported from datasketches-cpp filters/test/bloom_filter_test.cpp, bit_array_ops_test.cpp
 * and Java BloomFilterTest / BloomFilterCorruptImageTest. */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { BloomFilter } from '../../src/filters/bloom-filter';
import { xxHash64 } from '../../src/common/xxhash64';

const MAX_FILTER_SIZE_BITS = (2147483647 - 32) * 64;

function patchU64(bytes: Uint8Array, offset: number, value: bigint): Uint8Array {
  const b = bytes.slice();
  new DataView(b.buffer).setBigUint64(offset, BigInt.asUintN(64, value), true);
  return b;
}

function patchU32(bytes: Uint8Array, offset: number, value: number): Uint8Array {
  const b = bytes.slice();
  new DataView(b.buffer).setUint32(offset, value, true);
  return b;
}

describe('BloomFilter construction', () => {
  it('rejects invalid constructor args', () => {
    expect(() => BloomFilter.createBySize(0, 4)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(2 ** 60, 4)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(MAX_FILTER_SIZE_BITS + 1, 4)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(65535, 0)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(65535, 65536)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(100.5, 3)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(100, 2.5)).toThrow(RangeError);
    expect(() => BloomFilter.createBySize(100, 3, 1.5)).toThrow(RangeError);
    expect(() => BloomFilter.createByAccuracy(0, 0.01)).toThrow(RangeError);
    expect(() => BloomFilter.createByAccuracy(100, 0)).toThrow(RangeError);
    expect(() => BloomFilter.createByAccuracy(100, 1.5)).toThrow(RangeError);
    expect(() => BloomFilter.createByAccuracy(100, NaN)).toThrow(RangeError);
    // fpp = 1 suggests 0 hash functions, which no filter can have (as in C++)
    expect(BloomFilter.suggestNumHashes(1.0)).toBe(0);
    expect(() => BloomFilter.createByAccuracy(100, 1.0)).toThrow(RangeError);
  });

  it('standard constructors agree', () => {
    const numItems = 4000;
    const fpp = 0.01;
    const numBits = BloomFilter.suggestNumFilterBits(numItems, fpp);
    const numHashes = BloomFilter.suggestNumHashes(numItems, numBits);
    const seed = 89023;
    let bf = BloomFilter.createBySize(numBits, numHashes, seed);
    const adjusted = Math.ceil(numBits / 64) * 64;
    expect(bf.getCapacity()).toBe(adjusted);
    expect(bf.getNumHashes()).toBe(numHashes);
    expect(bf.getSeed()).toBe(BigInt(seed));
    expect(bf.isEmpty()).toBe(true);

    bf = BloomFilter.createByAccuracy(numItems, fpp, seed);
    expect(bf.getCapacity()).toBe(adjusted);
    expect(bf.getNumHashes()).toBe(numHashes);
    expect(bf.getSeed()).toBe(BigInt(seed));
    expect(bf.isEmpty()).toBe(true);
    expect(BloomFilter.getSerializedSizeBytes(numBits)).toBe(32 + adjusted / 8);
    expect(bf.getSerializedSizeBytes()).toBe(24);
    expect(() => BloomFilter.getSerializedSizeBytes(0)).toThrow(RangeError);
  });

  it('capacity is rounded up to a multiple of 64 bits', () => {
    expect(BloomFilter.createBySize(1, 3).getCapacity()).toBe(64);
    expect(BloomFilter.createBySize(63, 3).getCapacity()).toBe(64);
    expect(BloomFilter.createBySize(64, 3).getCapacity()).toBe(64);
    expect(BloomFilter.createBySize(65, 3).getCapacity()).toBe(128);
  });

  it('random seeds are 64-bit and differ', () => {
    const a = BloomFilter.createBySize(64, 3).getSeed();
    const b = BloomFilter.createBySize(64, 3).getSeed();
    expect(a).not.toBe(b);
    expect(a >= 0n && a < 2n ** 64n).toBe(true);
    expect(BloomFilter.generateRandomSeed() < 2n ** 64n).toBe(true);
  });

  it('parameter suggestions', () => {
    expect(BloomFilter.suggestNumHashes(0.5)).toBe(1);
    expect(BloomFilter.suggestNumHashes(0.01)).toBe(7);
    expect(BloomFilter.suggestNumFilterBits(4000, 0.01)).toBe(38341);
    expect(BloomFilter.suggestNumHashes(4000, 38341)).toBe(7);
    // results even beyond the capacity of a single filter
    expect(BloomFilter.suggestNumHashes(10, 2 ** 36)).toBe(65535);
    expect(BloomFilter.suggestNumHashes(2 ** 40, 64)).toBe(1);
    expect(() => BloomFilter.suggestNumHashes(0, 100)).toThrow(RangeError);
    expect(() => BloomFilter.suggestNumHashes(100, 0)).toThrow(RangeError);
    expect(() => BloomFilter.suggestNumHashes(100, MAX_FILTER_SIZE_BITS + 1)).toThrow(RangeError);
    expect(() => BloomFilter.suggestNumHashes(0)).toThrow(RangeError);
    expect(() => BloomFilter.suggestNumFilterBits(10, 2)).toThrow(RangeError);
  });
});

describe('BloomFilter operations', () => {
  it('basic operations', () => {
    const numItems = 5000;
    const bf = BloomFilter.createByAccuracy(numItems, 0.01, 4897301548054n);
    expect(bf.isEmpty()).toBe(true);
    expect(bf.getBitsUsed()).toBe(0);
    for (let i = 0; i < numItems; i++) bf.queryAndUpdate(i);
    expect(bf.isEmpty()).toBe(false);
    expect(bf.getBitsUsed()).toBe(24793);
    expect(Math.abs(bf.getBitsUsed() / (0.5 * bf.getCapacity()) - 1)).toBeLessThan(0.05);
    let numFound = 0;
    for (let i = numItems; i < bf.getCapacity(); i++) if (bf.query(i)) numFound++;
    expect(numFound).toBe(423);
    expect(bf.getFillPercentage()).toBeCloseTo(24793 / bf.getCapacity(), 12);

    bf.reset();
    expect(bf.isEmpty()).toBe(true);
    expect(bf.getBitsUsed()).toBe(0);
    expect(bf.query(1)).toBe(false);
  });

  it('query and update report prior membership', () => {
    const bf = BloomFilter.createBySize(1024, 3, 1);
    expect(bf.queryAndUpdate('apple')).toBe(false);
    expect(bf.queryAndUpdate('apple')).toBe(true);
    expect(bf.query('apple')).toBe(true);
    expect(bf.queryAndUpdateDouble(1.5)).toBe(false);
    expect(bf.queryDouble(1.5)).toBe(true);
    expect(bf.query(1.5)).toBe(true); // a non-integral number is a double either way
    expect(bf.getBitsUsed()).toBeLessThanOrEqual(6);
    expect(bf.getBitsUsed()).toBeGreaterThan(0);
  });

  it('ignores empty strings and empty arrays', () => {
    const bf = BloomFilter.createBySize(1024, 3, 1);
    bf.update('');
    bf.update(new Uint8Array(0));
    bf.update(new Int32Array(0));
    expect(bf.isEmpty()).toBe(true);
    expect(bf.queryAndUpdate('')).toBe(false);
    expect(bf.queryAndUpdate(new Uint8Array(0))).toBe(false);
    expect(bf.isEmpty()).toBe(true);
    bf.invert(); // every bit set: everything is "present", except ignored items
    expect(bf.query('')).toBe(false);
    expect(bf.query(new Uint8Array(0))).toBe(false);
    expect(bf.query('x')).toBe(true);
  });

  it('distinguishes integer and double semantics like C++ update(int64_t) / update(double)', () => {
    const a = BloomFilter.createBySize(1 << 16, 3, 5);
    a.update(2); // int64
    const b = BloomFilter.createBySize(1 << 16, 3, 5);
    b.updateDouble(2); // double
    expect(a.serialize()).not.toEqual(b.serialize());
    // -0 and NaN are canonicalized by the double path
    const c = BloomFilter.createBySize(1 << 16, 3, 5);
    c.updateDouble(-0);
    expect(c.queryDouble(0)).toBe(true);
    c.updateDouble(NaN);
    expect(c.query(NaN)).toBe(true);
    expect(c.queryDouble(Number.NaN)).toBe(true);
    // integral bigints and numbers are the same int64
    const d = BloomFilter.createBySize(1 << 16, 3, 5);
    d.update(-12345n);
    expect(d.query(-12345)).toBe(true);
    d.update(2n ** 64n - 1n); // uint64 max == int64 -1
    expect(d.query(-1)).toBe(true);
  });

  it('rejects unsupported inputs', () => {
    const bf = BloomFilter.createBySize(64, 3, 1);
    expect(() => bf.update({} as never)).toThrow(TypeError);
    expect(() => bf.query(null as never)).toThrow(TypeError);
    expect(() => bf.update(2n ** 64n)).toThrow(RangeError);
    expect(() => bf.update(-(2n ** 63n) - 1n)).toThrow(RangeError);
  });

  it('hashes typed arrays as their raw bytes', () => {
    const bf = BloomFilter.createBySize(4096, 3, 1);
    const ints = new Int32Array([1, 2, 3]);
    bf.update(ints);
    expect(bf.query(new Uint8Array(ints.buffer))).toBe(true);
    const big = new Uint8Array(64);
    big.set([9, 8, 7], 10);
    bf.update(big.subarray(10, 13));
    expect(bf.query(new Uint8Array([9, 8, 7]))).toBe(true);
    expect(bf.query(new DataView(big.buffer, 10, 3))).toBe(true);
  });

  it('inversion', () => {
    const numBits = 8192;
    const bf = BloomFilter.createBySize(numBits, 3, 1234);
    const n = 500;
    for (let i = 0; i < n; i++) bf.update(i);
    const numBitsSet = bf.getBitsUsed();
    bf.invert();
    expect(bf.getBitsUsed()).toBe(numBits - numBitsSet);
    let found = 0;
    for (let i = 0; i < n; i++) if (bf.query(i)) found++;
    expect(found).toBeLessThan(n / 10);
    found = 0;
    for (let i = n; i < numBits; i++) if (bf.query(i)) found++;
    expect(found).toBeGreaterThan(n);
    // inverting an empty filter sets every bit
    const e = BloomFilter.createBySize(128, 2, 1);
    e.invert();
    expect(e.getBitsUsed()).toBe(128);
    expect(e.isEmpty()).toBe(false);
  });

  it('incompatible set operations', () => {
    const numBits = 32768;
    const bf1 = BloomFilter.createBySize(numBits, 4, 1);
    const bf2 = BloomFilter.createBySize(2 * numBits, 4, 1);
    expect(bf1.isCompatible(bf2)).toBe(false);
    expect(() => bf1.union(bf2)).toThrow(Error);
    const bf3 = BloomFilter.createBySize(numBits, 8, 1);
    expect(() => bf1.intersect(bf3)).toThrow(Error);
    const bf4 = BloomFilter.createBySize(numBits, 4, 2);
    expect(() => bf1.union(bf4)).toThrow(Error);
    expect(() => bf1.difference(bf4)).toThrow(Error);
    expect(bf1.isCompatible(BloomFilter.createBySize(numBits - 10, 4, 1))).toBe(true); // same capacity
  });

  it('basic union', () => {
    const numBits = 12288;
    const bf1 = BloomFilter.createBySize(numBits, 4, 99);
    const bf2 = BloomFilter.createBySize(numBits, 4, 99);
    const n = 1000;
    const maxItem = (3 * n) / 2 - 1;
    for (let i = 0; i < n; i++) {
      bf1.queryAndUpdate(i);
      bf2.update(n / 2 + i);
    }
    bf1.union(bf2);
    for (let i = 0; i < maxItem; i++) expect(bf1.query(i)).toBe(true);
    let found = 0;
    for (let i = maxItem; i < numBits; i++) if (bf1.query(i)) found++;
    expect(found).toBeLessThan(numBits / 10);
  });

  it('basic intersection', () => {
    const numBits = 8192;
    const bf1 = BloomFilter.createBySize(numBits, 5, 7);
    const bf2 = BloomFilter.createBySize(numBits, 5, 7);
    const n = 1024;
    const maxItem = (3 * n) / 2 - 1;
    for (let i = 0; i < n; i++) {
      bf1.update(i);
      bf2.update(n / 2 + i);
    }
    bf1.intersect(bf2);
    for (let i = n / 2; i < n; i++) expect(bf1.query(i)).toBe(true);
    let found = 0;
    for (let i = 0; i < n / 2; i++) if (bf1.query(i)) found++;
    for (let i = maxItem; i < numBits; i++) if (bf1.query(i)) found++;
    expect(found).toBeLessThan(numBits / 10);
  });

  it('difference removes the bits of the other filter (Java andNot)', () => {
    const a = BloomFilter.createBySize(4096, 3, 11);
    const b = BloomFilter.createBySize(4096, 3, 11);
    for (let i = 0; i < 100; i++) a.update(i);
    for (let i = 50; i < 100; i++) b.update(i);
    a.getBitsUsed();
    b.getBitsUsed();
    const aBits = a.serialize().subarray(32);
    const bBits = b.serialize().subarray(32);
    let expectedBits = 0;
    for (let i = 0; i < aBits.length; i++) {
      for (let v = aBits[i]! & ~bBits[i]! & 0xff; v !== 0; v &= v - 1) expectedBits++;
    }
    a.difference(b);
    expect(a.getBitsUsed()).toBe(expectedBits);
    for (let i = 50; i < 100; i++) expect(a.query(i)).toBe(false);
  });

  it('defers the bit count across chained set operations and queries', () => {
    const a = BloomFilter.createBySize(4096, 3, 9);
    const b = a.copy();
    a.update(1);
    b.update(2);
    a.union(b);
    expect(a.query(2)).toBe(true);
    expect(a['countPending']).toBe(true);
    a.intersect(b);
    expect(a['countPending']).toBe(true);
    a.invert();
    expect(a.query(2)).toBe(false);
    expect(a['countPending']).toBe(true);
    expect(a.getBitsUsed()).toBe(a.getCapacity() - b.getBitsUsed());
    a.invert();
    expect(a.serialize()).toEqual(b.serialize());
    a.difference(b);
    expect(a['countPending']).toBe(true);
    expect(a.query(2)).toBe(false);
    expect(a.serialize()).toHaveLength(24);
  });

  it('keeps set results clean on the wire until the next regular update', () => {
    const a = BloomFilter.createBySize(4096, 3, 9);
    const b = a.copy();
    a.update(1);
    b.update(2);
    a.union(b);
    expect(a.queryAndUpdate(3)).toBe(false);
    const expected = BloomFilter.createBySize(4096, 3, 9);
    for (const item of [1, 2, 3]) expected.queryAndUpdate(item);
    expect(a.copy().serialize()).toEqual(expected.serialize());
    a.update(4);
    expected.update(4);
    expect(a.serialize()).toEqual(expected.serialize());
  });

  it('copy is independent', () => {
    const a = BloomFilter.createBySize(1024, 3, 1);
    a.update('x');
    const b = a.copy();
    b.update('y');
    expect(a.query('y')).toBe(false);
    expect(b.query('x')).toBe(true);
    expect(b.serialize()).not.toEqual(a.serialize());
    expect(a.copy().serialize()).toEqual(a.serialize());
  });
});

describe('BloomFilter serialization', () => {
  it('empty serialization round trip', () => {
    const bf = BloomFilter.createBySize(32769, 7, 42);
    const bytes = bf.serialize();
    expect(bytes.length).toBe(bf.getSerializedSizeBytes());
    expect(bytes.length).toBe(24);
    const d = BloomFilter.deserialize(bytes);
    expect(d.getCapacity()).toBe(bf.getCapacity());
    expect(d.getSeed()).toBe(bf.getSeed());
    expect(d.getNumHashes()).toBe(bf.getNumHashes());
    expect(d.isEmpty()).toBe(true);
    expect(d.serialize()).toEqual(bytes);
  });

  it('non-empty serialization round trip with doubles', () => {
    const numBits = 32768;
    const bf = BloomFilter.createBySize(numBits, 5, 1001);
    const n = 1000;
    for (let i = 0; i < n; i++) bf.update(0.5 + i);
    let fpCount = 0;
    for (let i = n; i < numBits; i++) if (bf.query(0.5 + i)) fpCount++;
    const bytes = bf.serialize();
    expect(bytes.length).toBe(bf.getSerializedSizeBytes());
    const d = BloomFilter.deserialize(bytes);
    expect(d.getCapacity()).toBe(bf.getCapacity());
    expect(d.isEmpty()).toBe(false);
    let fp2 = 0;
    for (let i = 0; i < numBits; i++) {
      const v = d.query(0.5 + i);
      if (i < n) expect(v).toBe(true);
      else if (v) fp2++;
    }
    expect(fp2).toBe(fpCount);
  });

  it('writes the dirty marker after update() and the exact count otherwise', () => {
    const bf = BloomFilter.createBySize(256, 3, 123);
    bf.update('a');
    let bytes = bf.serialize();
    expect(new DataView(bytes.buffer).getBigUint64(24, true)).toBe(0xffffffffffffffffn);
    const used = bf.getBitsUsed(); // recounts and clears the dirty flag, as in C++
    bytes = bf.serialize();
    expect(new DataView(bytes.buffer).getBigUint64(24, true)).toBe(BigInt(used));
    expect(BloomFilter.deserialize(bytes).getBitsUsed()).toBe(used);
  });

  it('queryAndUpdate after update() keeps the image valid', () => {
    // C++ loses the dirty flag here and writes an image that it then rejects; the count stays
    // stale but marked dirty here, so the image remains readable everywhere
    const bf = BloomFilter.createBySize(256, 3, 123);
    bf.update('a');
    bf.queryAndUpdate('b');
    const d = BloomFilter.deserialize(bf.serialize());
    expect(d.getBitsUsed()).toBe(bf.getBitsUsed());
    expect(d.query('a') && d.query('b')).toBe(true);
  });

  it('rejects an inconsistent number of bits set', () => {
    const bf = BloomFilter.createByAccuracy(100, 0.01, 3);
    bf.update('apple');
    bf.update('banana');
    const actual = bf.getBitsUsed();
    expect(actual).toBeGreaterThan(1);
    for (const count of [0, actual - 1, actual + 1]) {
      const bytes = patchU64(bf.serialize(), 24, BigInt(count));
      expect(() => BloomFilter.deserialize(bytes)).toThrow(SketchFormatError);
    }
  });

  it('rejects truncated images', () => {
    const empty = BloomFilter.createBySize(32769, 7, 1).serialize();
    for (let len = 0; len < empty.length; len++) {
      expect(() => BloomFilter.deserialize(empty.subarray(0, len))).toThrow(SketchFormatError);
    }
    const bf = BloomFilter.createBySize(1000, 3, 1);
    bf.update(1);
    const full = bf.serialize();
    for (const len of [8, 24, 31, 32, 33, full.length - 8, full.length - 1]) {
      expect(() => BloomFilter.deserialize(full.subarray(0, len))).toThrow(SketchFormatError);
    }
  });

  it('rejects a zero-length bit array', () => {
    const bf = BloomFilter.createBySize(64, 3, 1);
    bf.update('apple');
    let bytes = patchU32(bf.serialize(), 16, 0);
    bytes = patchU64(bytes, 24, 0n);
    expect(() => BloomFilter.deserialize(bytes)).toThrow(SketchFormatError);
    const empty = patchU32(BloomFilter.createBySize(64, 3, 1).serialize(), 16, 0);
    expect(() => BloomFilter.deserialize(empty)).toThrow(SketchFormatError);
  });

  it('rejects corrupt headers', () => {
    const bf = BloomFilter.createBySize(64, 3, 1);
    bf.update(5);
    const good = bf.serialize();
    const bad = (offset: number, value: number): Uint8Array => {
      const b = good.slice();
      b[offset] = value;
      return b;
    };
    expect(() => BloomFilter.deserialize(bad(0, 2))).toThrow(SketchFormatError); // preamble longs
    expect(() => BloomFilter.deserialize(bad(0, 5))).toThrow(SketchFormatError);
    expect(() => BloomFilter.deserialize(bad(0, 3))).toThrow(SketchFormatError); // short, but not empty
    expect(() => BloomFilter.deserialize(bad(1, 2))).toThrow(SketchFormatError); // serial version
    expect(() => BloomFilter.deserialize(bad(2, 18))).toThrow(SketchFormatError); // family
    const noHashes = good.slice();
    noHashes[4] = 0;
    noHashes[5] = 0;
    expect(() => BloomFilter.deserialize(noHashes)).toThrow(SketchFormatError);
    const tooBig = patchU32(good, 16, 0x7fffffff);
    expect(() => BloomFilter.deserialize(tooBig)).toThrow(SketchFormatError);
    expect(() => BloomFilter.deserialize(new Uint8Array(0))).toThrow(SketchFormatError);
    expect(() => BloomFilter.deserialize('x' as never)).toThrow(TypeError);
  });

  it('reads an image with an offset into a larger buffer', () => {
    const bf = BloomFilter.createBySize(640, 4, 77);
    for (let i = 0; i < 20; i++) bf.update(`item${i}`);
    const bytes = bf.serialize();
    const big = new Uint8Array(bytes.length + 13);
    big.set(bytes, 13);
    const d = BloomFilter.deserialize(big.subarray(13));
    for (let i = 0; i < 20; i++) expect(d.query(`item${i}`)).toBe(true);
  });

  it('toString', () => {
    const bf = BloomFilter.createBySize(64, 2, 3);
    expect(bf.toString()).toBe(
      '### Bloom Filter Summary:\n   num_bits   : 64\n   num_hashes : 2\n   seed       : 3\n' +
        '   is_dirty   : false\n   bits_used  : 0\n   fill %     : 0\n### End filter summary\n\n',
    );
    bf.update(1);
    expect(bf.toString()).toContain('is_dirty   : true');
    expect(bf.toString(true)).toMatch(/\n0: [01]{8}( [01]{8}){7} \n\n\n$/);
  });
});

describe('BloomFilter bit positions', () => {
  // reference: index_i = ((h0 + i * h1) >> 1) mod capacity, with h0 = XXH64(item, seed) and
  // h1 = XXH64(item, h0), computed with bigints
  const expectedBits = (item: Uint8Array, seed: bigint, numHashes: number, capacity: number): number[] => {
    const h0 = xxHash64(item, seed);
    const h1 = xxHash64(item, h0);
    const out: number[] = [];
    for (let i = 1n; i <= BigInt(numHashes); i++) {
      out.push(Number((BigInt.asUintN(64, h0 + i * h1) >> 1n) % BigInt(capacity)));
    }
    return out;
  };
  const isSet = (bytes: Uint8Array, bit: number): boolean =>
    (bytes[32 + Math.floor(bit / 8)]! & (1 << (bit % 8))) !== 0;

  for (const numBits of [64 * 1000 + 64, 2 ** 26, 2 ** 26 + 64, 2 ** 27 + 4096]) {
    it(`sets the reference bits in a filter of ${numBits} bits`, () => {
      const seed = 0xdeadbeefcafef00dn;
      const bf = BloomFilter.createBySize(numBits, 5, seed);
      const items = ['x', 'apple', 'a much longer item that spans more than thirty-two bytes'];
      for (const s of items) bf.update(s);
      const bytes = bf.serialize();
      for (const s of items) {
        for (const bit of expectedBits(new TextEncoder().encode(s), seed, 5, bf.getCapacity())) {
          expect(isSet(bytes, bit)).toBe(true);
        }
      }
      expect(bf.getBitsUsed()).toBeLessThanOrEqual(15);
      expect(bf.getBitsUsed()).toBeGreaterThan(10);
    });
  }
});

describe('BloomFilter allocation (D14)', () => {
  const MiB = 1024 * 1024;
  const hex = (s: string): Uint8Array => new Uint8Array(s.split(/\s+/).map((b) => parseInt(b, 16)));
  const arrayBuffers = (): number => process.memoryUsage().arrayBuffers;

  it('an empty image declaring a huge filter allocates no bit array', () => {
    // 2^28 longs: 2 GiB of bits if allocated eagerly
    const image = hex('03 01 15 04 03 00 00 00 d2 04 00 00 00 00 00 00 00 00 00 10 00 00 00 00');
    const before = arrayBuffers();
    const bf = BloomFilter.deserialize(image);
    expect(bf.isEmpty()).toBe(true);
    expect(bf.getCapacity()).toBe(2 ** 34);
    expect(bf.query('a')).toBe(false);
    expect(bf.queryDouble(1.5)).toBe(false);
    expect(bf.getBitsUsed()).toBe(0);
    expect(bf.getFillPercentage()).toBe(0);
    expect(bf.toString()).toContain('bits_used  : 0');
    const c = bf.copy();
    c.intersect(bf);
    c.difference(bf);
    c.union(bf); // the other filter has no bits: nothing to add
    expect(c.isEmpty()).toBe(true);
    expect(bf.serialize()).toEqual(image); // byte-identical, still without bits
    expect(arrayBuffers() - before).toBeLessThan(64 * MiB);
  });

  it('a non-empty image is checked for its bit array before it is allocated', () => {
    const image = hex(
      '04 01 15 00 03 00 00 00 d2 04 00 00 00 00 00 00 00 00 00 10 00 00 00 00 ff ff ff ff ff ff ff ff',
    );
    const before = arrayBuffers();
    expect(() => BloomFilter.deserialize(image)).toThrow(SketchFormatError);
    expect(arrayBuffers() - before).toBeLessThan(64 * MiB);
  });

  it('a filter read from an empty image updates and combines like a new one', () => {
    const fresh = BloomFilter.createBySize(1000, 3, 77);
    const read = BloomFilter.deserialize(fresh.serialize());
    for (const bf of [fresh, read]) {
      bf.update('x');
      bf.queryAndUpdate(5);
    }
    expect(read.serialize()).toEqual(fresh.serialize());
    const u = BloomFilter.deserialize(BloomFilter.createBySize(1000, 3, 77).serialize());
    u.union(fresh);
    expect(u.query('x')).toBe(true);
    const inv = BloomFilter.createBySize(128, 2, 1);
    inv.invert();
    expect(inv.getBitsUsed()).toBe(128);
  });

  it('probes a dirty-marked image without counting the whole bitmap', () => {
    const bf = BloomFilter.createBySize(4096, 3, 9);
    bf.update('apple');
    bf.updateDouble(2);
    const read = BloomFilter.deserialize(bf.serialize());
    bf.getBitsUsed(); // eagerly counted reference

    expect(read.query('apple')).toBe(true);
    expect(read.queryDouble(2)).toBe(true);
    expect(read.query('banana')).toBe(false);
    expect(read.queryAndUpdate('banana')).toBe(false);
    expect(read.queryAndUpdate('banana')).toBe(true);
    expect(read.queryAndUpdateDouble(3)).toBe(false);
    expect(read['countPending']).toBe(true);

    bf.queryAndUpdate('banana');
    bf.queryAndUpdateDouble(3);
    expect(read.copy().serialize()).toEqual(bf.serialize());
    expect(read.getBitsUsed()).toBe(bf.getBitsUsed());
    expect(read['countPending']).toBe(false);
  });

  it('a dirty-marked image is counted when first needed, as C++ counts it on reading', () => {
    const bf = BloomFilter.createBySize(4096, 3, 9);
    for (let i = 0; i < 100; i++) bf.update(i);
    const dirtyImage = bf.serialize(); // count written as the dirty marker
    const read = BloomFilter.deserialize(dirtyImage);
    const counted = bf.getBitsUsed();
    expect(read.serialize()).toEqual(bf.serialize()); // now with the exact count, like C++
    expect(BloomFilter.deserialize(dirtyImage).getBitsUsed()).toBe(counted);
    const q = BloomFilter.deserialize(dirtyImage);
    expect(q.queryAndUpdate(100_000)).toBe(false);
    expect(q.getBitsUsed()).toBeGreaterThan(counted);
    expect(BloomFilter.deserialize(q.serialize()).getBitsUsed()).toBe(q.getBitsUsed());
  });
});
