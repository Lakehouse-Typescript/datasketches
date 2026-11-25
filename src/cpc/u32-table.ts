/*
 * A highly specialized linear-probing hash table of 32-bit row/column pairs, designed as a part
 * of the CPC sketch. Ported from datasketches-cpp cpc/include/u32_table.hpp and u32_table_impl.hpp
 * (Java: PairTable.java).
 *
 * The table is indexed by the high bits of the item (items are `row << 6 | col`), so its contents
 * are nearly sorted, which the compressor exploits.
 */

import { SketchFormatError } from '../common/byte-io';
import { EMPTY_SLOT } from './cpc-util';

const UPSIZE_NUMER = 3;
const UPSIZE_DENOM = 4;
const DOWNSIZE_NUMER = 1;
const DOWNSIZE_DENOM = 4;

/** @internal Hash table of row/column pairs used by the CPC sketch. */
export class U32Table {
  /** log2 of the number of slots */
  lgSize: number;
  /** number of significant bits in the items (6 + lgK) */
  readonly numValidBits: number;
  /** number of items stored */
  numItems: number;
  /** slots; EMPTY_SLOT marks an empty slot */
  slots: Uint32Array;

  constructor(lgSize: number, numValidBits: number) {
    if (lgSize < 2) throw new RangeError('lgSize must be >= 2');
    if (numValidBits < 1 || numValidBits > 32) throw new RangeError('numValidBits must be between 1 and 32');
    this.lgSize = lgSize;
    this.numValidBits = numValidBits;
    this.numItems = 0;
    this.slots = new Uint32Array(1 << lgSize).fill(EMPTY_SLOT);
  }

  /** Deep copy. */
  copy(): U32Table {
    const t = new U32Table(2, this.numValidBits);
    t.lgSize = this.lgSize;
    t.numItems = this.numItems;
    t.slots = this.slots.slice();
    return t;
  }

  /** Removes all items (keeps the current size). */
  clear(): void {
    this.slots.fill(EMPTY_SLOT);
    this.numItems = 0;
  }

  /** Returns true iff the item was new and was therefore added to the table. */
  maybeInsert(item: number): boolean {
    const index = this.lookup(item);
    const slot = this.slots[index]!;
    if (slot === item) return false;
    if (slot !== EMPTY_SLOT) throw new Error('could not insert');
    this.slots[index] = item;
    this.numItems++;
    if (UPSIZE_DENOM * this.numItems > UPSIZE_NUMER * (1 << this.lgSize)) {
      this.rebuild(this.lgSize + 1);
    }
    return true;
  }

  /** Returns true iff the item was present and was therefore removed from the table. */
  maybeDelete(item: number): boolean {
    const index = this.lookup(item);
    const slots = this.slots;
    if (slots[index] === EMPTY_SLOT) return false;
    if (slots[index] !== item) throw new Error('item does not exist');
    if (this.numItems === 0) throw new Error('delete error');
    // delete the item
    slots[index] = EMPTY_SLOT;
    this.numItems--;
    // re-insert all items between the freed slot and the next empty slot
    const mask = (1 << this.lgSize) - 1;
    let probe = (index + 1) & mask;
    let fetched = slots[probe]!;
    while (fetched !== EMPTY_SLOT) {
      slots[probe] = EMPTY_SLOT;
      this.mustInsert(fetched);
      probe = (probe + 1) & mask;
      fetched = slots[probe]!;
    }
    // shrink if necessary
    if (DOWNSIZE_DENOM * this.numItems < DOWNSIZE_NUMER * (1 << this.lgSize) && this.lgSize > 2) {
      this.rebuild(this.lgSize - 1);
    }
    return true;
  }

  /**
   * Builds a table from decompressed pairs (part of the decompression scheme).
   * @throws SketchFormatError if the pairs contain duplicates
   */
  static makeFromPairs(pairs: Uint32Array, numPairs: number, lgK: number): U32Table {
    let lgNumSlots = 2;
    while (UPSIZE_DENOM * numPairs > UPSIZE_NUMER * 2 ** lgNumSlots) lgNumSlots++;
    const table = new U32Table(lgNumSlots, 6 + lgK);
    // Note: there is a possible "snowplow effect" here because the caller is passing in a sorted
    // pairs array. However, we are starting out with the correct final table size, so the problem
    // might not occur.
    for (let i = 0; i < numPairs; i++) {
      const item = pairs[i]!;
      const index = table.lookup(item);
      if (table.slots[index] === item) throw new SketchFormatError('duplicate row/column pair in table');
      table.slots[index] = item;
    }
    table.numItems = numPairs;
    return table;
  }

  private lookup(item: number): number {
    const mask = (1 << this.lgSize) - 1;
    const shift = this.numValidBits - this.lgSize;
    let probe = item >>> shift;
    if (probe > mask) throw new SketchFormatError('probe out of range');
    const slots = this.slots;
    while (slots[probe] !== item && slots[probe] !== EMPTY_SLOT) {
      probe = (probe + 1) & mask;
    }
    return probe;
  }

  /** Inserts an item known to be absent; counts and resizing must be handled by the caller. */
  private mustInsert(item: number): void {
    const index = this.lookup(item);
    if (this.slots[index] === item) throw new Error('item exists');
    if (this.slots[index] !== EMPTY_SLOT) throw new Error('could not insert');
    this.slots[index] = item;
  }

  private rebuild(newLgSize: number): void {
    if (newLgSize < 2) throw new Error('lgSize must be >= 2');
    const oldSize = 1 << this.lgSize;
    const newSize = 1 << newLgSize;
    if (newSize <= this.numItems) throw new Error('newSize <= numItems');
    const oldSlots = this.slots;
    this.slots = new Uint32Array(newSize).fill(EMPTY_SLOT);
    this.lgSize = newLgSize;
    for (let i = 0; i < oldSize; i++) {
      if (oldSlots[i] !== EMPTY_SLOT) this.mustInsert(oldSlots[i]!);
    }
  }

  /**
   * Extracts the items, usually undoing the wrap-around of the linear probing so that the result
   * is nearly sorted (sort it with {@link U32Table.introspectiveInsertionSort}).
   */
  unwrappingGetItems(): Uint32Array {
    const numItems = this.numItems;
    const result = new Uint32Array(numItems);
    if (numItems === 0) return result;
    const tableSize = 1 << this.lgSize;
    const slots = this.slots;
    let i = 0;
    let l = 0;
    let r = numItems - 1;

    // special rules for the region before the first empty slot
    const hiBit = 2 ** (this.numValidBits - 1);
    while (i < tableSize && slots[i] !== EMPTY_SLOT) {
      const item = slots[i++]!;
      if ((item & hiBit) !== 0)
        result[r--] = item; // this item was probably wrapped, move to end
      else result[l++] = item;
    }

    // the rest of the table is processed normally
    while (i < tableSize) {
      const item = slots[i++]!;
      if (item !== EMPTY_SLOT) result[l++] = item;
    }
    if (l !== r + 1) throw new Error('unwrapping error');
    return result;
  }

  /** Merges two sorted runs into `arrC`; safe in carefully designed overlapping scenarios. */
  static merge(
    arrA: Uint32Array,
    startA: number,
    lengthA: number,
    arrB: Uint32Array,
    startB: number,
    lengthB: number,
    arrC: Uint32Array,
    startC: number,
  ): void {
    const limA = startA + lengthA;
    const limB = startB + lengthB;
    const limC = startC + lengthA + lengthB;
    let a = startA;
    let b = startB;
    for (let c = startC; c < limC; c++) {
      if (b >= limB) arrC[c] = arrA[a++]!;
      else if (a >= limA) arrC[c] = arrB[b++]!;
      else if (arrA[a]! < arrB[b]!) arrC[c] = arrA[a++]!;
      else arrC[c] = arrB[b++]!;
    }
    if (a !== limA || b !== limB) throw new Error('merging error');
  }

  /**
   * Insertion sort of `a[l, r)` that falls back to Shell sort when the input turns out not to be
   * nearly sorted (protects against quadratic cost).
   */
  static introspectiveInsertionSort(a: Uint32Array, l: number, r: number): void {
    const costLimit = 8 * (r - l);
    let cost = 0;
    for (let i = l + 1; i < r; i++) {
      let j = i;
      const v = a[i]!;
      while (j >= l + 1 && v < a[j - 1]!) {
        a[j] = a[j - 1]!;
        j--;
      }
      a[j] = v;
      cost += i - j; // distance moved is a measure of work
      if (cost > costLimit) {
        U32Table.knuthShellSort3(a, l, r);
        return;
      }
    }
  }

  /** Shell sort of `a[l, r)` with Knuth's 3h+1 gap sequence. */
  static knuthShellSort3(a: Uint32Array, l: number, r: number): void {
    let h = 1;
    while (h < Math.floor((r - l) / 9)) h = 3 * h + 1;
    for (; h > 0; h = Math.floor(h / 3)) {
      for (let i = l + h; i < r; i++) {
        let j = i;
        const v = a[i]!;
        while (j >= l + h && v < a[j - h]!) {
          a[j] = a[j - h]!;
          j -= h;
        }
        a[j] = v;
      }
    }
  }
}
