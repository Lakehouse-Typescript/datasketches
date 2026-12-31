import { describe, expect, it } from 'vitest';
import { ByteReader } from '../../src/common/byte-io';
import { BloomFilter } from '../../src/filters';

describe('Node buffer inputs', () => {
  it('reads unaligned signed longs and reports the exact value outside the safe range', () => {
    const bytes = Buffer.alloc(9);
    const limit = 2n ** 53n;
    for (const value of [1n - limit, -4294967297n, -1n, 0n, 4294967295n, limit - 1n]) {
      bytes.writeBigInt64LE(value, 1);
      expect(new ByteReader(bytes, 1).i64n()).toBe(Number(value));
    }
    for (const value of [-limit - 1n, -limit, limit, 2n ** 63n - 1n]) {
      bytes.writeBigInt64LE(value, 1);
      const reader = new ByteReader(bytes, 1);
      expect(() => reader.i64n('count')).toThrow(`count value is not a safe integer: ${value}`);
      expect(reader.remaining).toBe(0);
    }
  });

  it('copies bytes independently of the source buffer', () => {
    const source = Buffer.from([1, 2, 3]);
    const copy = new ByteReader(source).bytesCopy(2);
    source[0] = 9;
    expect(Array.from(copy)).toEqual([1, 2]);
    copy[1] = 8;
    expect(source[1]).toBe(2);
  });

  it('reads unaligned Bloom filter images without sharing their storage', () => {
    const filter = BloomFilter.createBySize(64, 3, 9001);
    filter.update('a');
    const image = filter.serialize();
    const buffer = Buffer.alloc(image.length + 1);
    buffer.set(image, 1);
    const copy = BloomFilter.deserialize(buffer.subarray(1));
    buffer.fill(0);
    expect(copy.query('a')).toBe(true);
    copy.update('b');
    expect(copy.query('b')).toBe(true);
  });
});
