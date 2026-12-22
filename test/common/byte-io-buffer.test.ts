import { describe, expect, it } from 'vitest';
import { ByteReader } from '../../src/common/byte-io';
import { BloomFilter } from '../../src/filters';

describe('Node buffer inputs', () => {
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
