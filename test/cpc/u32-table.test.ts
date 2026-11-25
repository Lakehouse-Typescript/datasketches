/*
 * Tests of the u32 hash table of the CPC sketch (C++ u32_table, Java PairTable / PairTableTest).
 */
import { describe, expect, it } from 'vitest';
import { SketchFormatError } from '../../src/common/byte-io';
import { EMPTY_SLOT } from '../../src/cpc/cpc-util';
import { U32Table } from '../../src/cpc/u32-table';
import { rng } from './helpers';

describe('U32Table', () => {
  it('validates its arguments', () => {
    expect(() => new U32Table(1, 16)).toThrow(RangeError);
    expect(() => new U32Table(2, 0)).toThrow(RangeError);
    expect(() => new U32Table(2, 33)).toThrow(RangeError);
    const t = new U32Table(2, 16);
    expect(t.numItems).toBe(0);
    expect(t.slots.length).toBe(4);
    expect(t.slots.every((s) => s === EMPTY_SLOT)).toBe(true);
  });

  it('inserts, finds and deletes, growing and shrinking', () => {
    const lgK = 10;
    const t = new U32Table(2, 6 + lgK);
    const next = rng(3);
    const items = new Set<number>();
    while (items.size < 3000) items.add(next() % (1 << (lgK + 6)));
    for (const item of items) expect(t.maybeInsert(item)).toBe(true);
    for (const item of items) expect(t.maybeInsert(item)).toBe(false);
    expect(t.numItems).toBe(items.size);
    expect(4 * t.numItems).toBeLessThanOrEqual(3 * t.slots.length);
    const sorted = [...items].sort((a, b) => a - b);
    const got = t.unwrappingGetItems();
    U32Table.introspectiveInsertionSort(got, 0, got.length);
    expect(Array.from(got)).toEqual(sorted);
    let remaining = items.size;
    for (const item of items) {
      expect(t.maybeDelete(item)).toBe(true);
      expect(t.maybeDelete(item)).toBe(false);
      remaining--;
      expect(t.numItems).toBe(remaining);
    }
    expect(t.slots.length).toBe(4);
  });

  it('unwrapping returns a nearly sorted array', () => {
    const t = new U32Table(4, 10);
    for (const item of [1023, 1022, 5, 300, 700, 1021]) t.maybeInsert(item);
    const items = t.unwrappingGetItems();
    expect(items.length).toBe(6);
    U32Table.introspectiveInsertionSort(items, 0, items.length);
    expect(Array.from(items)).toEqual([5, 300, 700, 1021, 1022, 1023]);
    expect(new U32Table(2, 10).unwrappingGetItems().length).toBe(0);
  });

  it('makeFromPairs builds a table and rejects duplicates', () => {
    const pairs = Uint32Array.from([1, 70, 700, 7000, 65000]);
    const t = U32Table.makeFromPairs(pairs, pairs.length, 10);
    expect(t.numItems).toBe(5);
    for (const p of pairs) expect(t.maybeInsert(p)).toBe(false);
    expect(() => U32Table.makeFromPairs(Uint32Array.from([3, 3]), 2, 10)).toThrow(SketchFormatError);
    expect(() => U32Table.makeFromPairs(Uint32Array.from([1 << 20]), 1, 10)).toThrow(SketchFormatError);
  });

  it('copy is independent', () => {
    const t = new U32Table(2, 16);
    t.maybeInsert(5);
    const c = t.copy();
    c.maybeInsert(6);
    expect(t.numItems).toBe(1);
    expect(c.numItems).toBe(2);
  });

  it('sorts (Java checkSort / checkSort2 / checkSort3) including values above 2^31', () => {
    const next = rng(11);
    for (const offset of [0, 3_000_000_000]) {
      const arr = new Uint32Array(10);
      for (let i = 0; i < arr.length; i++) arr[i] = offset + (next() % 10000);
      const expected = Array.from(arr).sort((a, b) => a - b);
      U32Table.introspectiveInsertionSort(arr, 0, arr.length);
      expect(Array.from(arr)).toEqual(expected);
    }
    const desc = Uint32Array.from({ length: 20 }, (_, i) => 20 - i + 1);
    U32Table.introspectiveInsertionSort(desc, 0, desc.length); // reverse order falls back to Shell sort
    expect(Array.from(desc)).toEqual(Array.from({ length: 20 }, (_, i) => i + 2));
    const random = Uint32Array.from({ length: 1000 }, () => next());
    const expected = Array.from(random).sort((a, b) => a - b);
    U32Table.knuthShellSort3(random, 0, random.length);
    expect(Array.from(random)).toEqual(expected);
    // sub-range only
    const part = Uint32Array.from([9, 8, 7, 3, 2, 1]);
    U32Table.introspectiveInsertionSort(part, 1, 5);
    expect(Array.from(part)).toEqual([9, 2, 3, 7, 8, 1]);
  });

  it('merges (Java checkMerge / checkMerge2), also in place', () => {
    const c = new Uint32Array(6);
    U32Table.merge(Uint32Array.from([1, 3, 5]), 0, 3, Uint32Array.from([2, 4, 6]), 0, 3, c, 0);
    expect(Array.from(c)).toEqual([1, 2, 3, 4, 5, 6]);
    const big = 3_000_000_000;
    U32Table.merge(
      Uint32Array.from([big + 1, big + 3, big + 5]),
      0,
      3,
      Uint32Array.from([big + 2, big + 4, big + 6]),
      0,
      3,
      c,
      0,
    );
    expect(Array.from(c)).toEqual([1, 2, 3, 4, 5, 6].map((x) => big + x));
    // the overlapping subarray trick of the HYBRID compressor
    const all = Uint32Array.from([0, 0, 0, 2, 4, 6]);
    U32Table.merge(Uint32Array.from([1, 3, 5]), 0, 3, all, 3, 3, all, 0);
    expect(Array.from(all)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
