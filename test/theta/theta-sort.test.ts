// Adversarial tests of the bucket sort / selection used for theta hash keys. Uniform hashes only
// exercise the fast path, so these inputs also hit the fallbacks: oversized buckets (comparison
// sort), high words spanning too few values (double mapping), duplicates, and tiny inputs. Every
// result is checked against a plain bigint sort.
import { describe, expect, it } from 'vitest';
import { Xoshiro128Random } from '../../src/common/random';
import { collectSortedKeys, kthSmallest, sortKeyWords, sortedOrder } from '../../src/theta/theta-sort';

const rnd = new Xoshiro128Random(2026);
const u32 = (): number => (rnd.nextDouble() * 4294967296) >>> 0;
const MAX63 = 0x7fffffffffffffffn;

type Gen = (n: number) => bigint[];

const generators: Record<string, Gen> = {
  uniform: (n) => Array.from({ length: n }, () => (BigInt(u32() >>> 1) << 32n) | BigInt(u32()) || 1n),
  'single high word': (n) => Array.from({ length: n }, () => (0x12345n << 32n) | BigInt((u32() | 1) >>> 0)),
  'two high words': (n) =>
    Array.from({ length: n }, (_, i) => (BigInt(i & 1) << 32n) | BigInt((u32() | 1) >>> 0)),
  'tiny keys (high word 0)': (n) => Array.from({ length: n }, () => BigInt((u32() % 1000) + 1)),
  'clustered near max': (n) => Array.from({ length: n }, () => MAX63 - BigInt(u32() % 5000)),
  'one dense cluster plus outliers': (n) =>
    Array.from({ length: n }, (_, i) =>
      i % 10 === 0 ? (BigInt(u32() >>> 1) << 32n) | BigInt(u32()) || 1n : (1n << 40n) + BigInt(i),
    ),
  'arithmetic progression': (n) => Array.from({ length: n }, (_, i) => BigInt(i + 1) * 0x10000000001n),
  'many duplicates': (n) => Array.from({ length: n }, () => BigInt((u32() % 7) + 1) << 33n),
  descending: (n) => Array.from({ length: n }, (_, i) => BigInt(n - i) << 20n),
};

const SIZES = [0, 1, 2, 3, 31, 32, 33, 64, 65, 200, 1000, 20000];

function toWords(keys: readonly bigint[]): Uint32Array {
  const b = new BigUint64Array(keys.length);
  for (let i = 0; i < keys.length; i++) b[i] = keys[i]!;
  return new Uint32Array(b.buffer);
}

function keyAt(words: Uint32Array, i: number): bigint {
  return new BigUint64Array(words.buffer, words.byteOffset, words.length >>> 1)[i]!;
}

const sortedRef = (keys: readonly bigint[]): bigint[] =>
  [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

describe('theta key sorting', () => {
  for (const [name, gen] of Object.entries(generators)) {
    it(`sortedOrder and sortKeyWords agree with a bigint sort: ${name}`, () => {
      for (const n of SIZES) {
        const keys = gen(n);
        const ref = sortedRef(keys);
        const words = toWords(keys);
        const order = sortedOrder(words, n);
        expect(order.length).toBe(n);
        expect(new Set(order).size).toBe(n); // a permutation
        expect(Array.from(order, (i) => keyAt(words, i))).toEqual(ref);
        const inPlace = toWords(keys);
        sortKeyWords(inPlace, n);
        expect(Array.from(new BigUint64Array(inPlace.buffer))).toEqual(ref);
      }
    });

    it(`kthSmallest selects the k-th key: ${name}`, () => {
      for (const n of SIZES.filter((s) => s > 0)) {
        const keys = gen(n);
        const ref = sortedRef(keys);
        const words = toWords(keys);
        const ks = n <= 65 ? Array.from({ length: n }, (_, k) => k) : [0, 1, n >> 1, n - 2, n - 1];
        for (const k of ks) expect(keyAt(words, kthSmallest(words, n, k))).toBe(ref[k]);
      }
    });

    it(`collectSortedKeys returns the sorted non-zero slots or defers: ${name}`, () => {
      for (const n of SIZES) {
        const keys = [...new Set(gen(n))];
        // a hash table with empty (zero) slots interleaved
        const table: bigint[] = [];
        for (const k of keys) table.push(0n, k, 0n);
        const result = collectSortedKeys(toWords(table));
        if (result === null) continue; // the caller falls back to a general sort
        expect(Array.from(result)).toEqual(sortedRef(keys));
      }
    });
  }

  it('only touches the first n keys', () => {
    const keys = generators.uniform!(100);
    const words = toWords(keys);
    sortKeyWords(words, 60);
    expect(Array.from(new BigUint64Array(words.buffer).subarray(0, 60))).toEqual(
      sortedRef(keys.slice(0, 60)),
    );
    expect(Array.from(new BigUint64Array(words.buffer).subarray(60))).toEqual(keys.slice(60));
  });
});
