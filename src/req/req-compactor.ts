/*
 * Relative-error compactor of the REQ sketch.
 * Ported from datasketches-cpp req/include/req_compactor.hpp and req_compactor_impl.hpp
 * (cross-checked with datasketches-java req/ReqCompactor.java).
 *
 * In high rank accuracy (HRA) mode the items live at the end of the buffer and compaction takes the
 * low end of the sorted items; in low rank accuracy (LRA) mode they live at the start and compaction
 * takes the high end.
 */

import { SketchFormatError, type ByteReader, type ByteWriter } from '../common/byte-io';
import { ctz32 } from '../common/bits';
import type { Comparator } from '../common/comparator';
import { randomBit, type RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import type { ItemBuffer, ItemOps } from '../kll/item-ops';

/** Minimum value of parameter k. @internal */
export const REQ_MIN_K = 4;
/** Maximum value of parameter k. @internal */
export const REQ_MAX_K = 1024;
/** Initial number of sections. @internal */
export const REQ_INIT_NUM_SECTIONS = 3;
/** Multiplier for nominal capacity. @internal */
const MULTIPLIER = 2;
const SQRT2_F = Math.fround(Math.SQRT2);

/** Size of a serialized compactor header in bytes. @internal */
export const REQ_COMPACTOR_HEADER_BYTES = 20;

/** Nearest even integer of a (float) value, as in the reference. @internal */
export function nearestEven(value: number): number {
  return Math.round(value / 2) * 2;
}

/**
 * Stable merge of the adjacent sorted runs `buf[first, middle)` and `buf[middle, last)`
 * (C++ `std::inplace_merge`: equivalent items of the first run come first).
 */
function inplaceMerge<T>(
  buf: ItemBuffer<T>,
  first: number,
  middle: number,
  last: number,
  comparator: Comparator<T>,
  scratch: ReqCompactor<T>,
): void {
  if (first === middle || middle === last) return;
  const len = middle - first;
  const tmp = scratch.scratchBuffer(len);
  scratch.ops.copy(buf, first, middle, tmp, 0);
  let i = 0;
  let j = middle;
  let k = first;
  while (i < len && j < last) {
    if (comparator(buf[j]!, tmp[i]!) < 0) buf[k++] = buf[j++]!;
    else buf[k++] = tmp[i++]!;
  }
  while (i < len) buf[k++] = tmp[i++]!;
}

/** @internal */
export class ReqCompactor<T> {
  readonly comparator: Comparator<T>;
  readonly ops: ItemOps<T>;
  readonly random: RandomSource;
  lgWeight: number;
  readonly hra: boolean;
  private coin: boolean; // random bit for compaction
  sorted: boolean;
  sectionSizeRaw: number; // a float32 value
  sectionSize: number;
  numSections: number;
  // 64-bit state of the deterministic compaction schedule as two unsigned 32-bit halves
  stateHi: number;
  stateLo: number;
  numItems: number;
  capacity: number; // 0 while items is null
  items: ItemBuffer<T> | null; // null until first use, see reserve()
  /** Change of the nominal capacity caused by the last compact() call. */
  lastNomCapacityDelta = 0;
  private scratch: ItemBuffer<T> | null = null;

  constructor(
    hra: boolean,
    lgWeight: number,
    sectionSize: number,
    comparator: Comparator<T>,
    ops: ItemOps<T>,
    random: RandomSource,
    sorted = true,
  ) {
    this.comparator = comparator;
    this.ops = ops;
    this.random = random;
    this.lgWeight = lgWeight;
    this.hra = hra;
    this.coin = false;
    this.sorted = sorted;
    this.sectionSizeRaw = Math.fround(sectionSize);
    this.sectionSize = sectionSize;
    this.numSections = REQ_INIT_NUM_SECTIONS;
    this.stateHi = 0;
    this.stateLo = 0;
    this.numItems = 0;
    this.capacity = 0;
    this.items = null;
  }

  /** Creates a deserialized compactor holding exactly the given items. */
  static restore<T>(
    hra: boolean,
    lgWeight: number,
    sorted: boolean,
    sectionSizeRaw: number,
    numSections: number,
    stateHi: number,
    stateLo: number,
    items: ItemBuffer<T>,
    numItems: number,
    comparator: Comparator<T>,
    ops: ItemOps<T>,
    random: RandomSource,
  ): ReqCompactor<T> {
    const c = new ReqCompactor<T>(hra, lgWeight, 0, comparator, ops, random, sorted);
    c.coin = randomBit(random) === 1;
    c.sectionSizeRaw = sectionSizeRaw;
    c.sectionSize = nearestEven(sectionSizeRaw);
    c.numSections = numSections;
    c.stateHi = stateHi;
    c.stateLo = stateLo;
    c.items = items;
    c.numItems = numItems;
    c.capacity = numItems;
    return c;
  }

  /** A temporary buffer of at least the given size, reused across merges. */
  scratchBuffer(size: number): ItemBuffer<T> {
    if (this.scratch === null || this.scratch.length < size) {
      this.scratch = this.ops.alloc(Math.max(size, this.scratch === null ? 0 : this.scratch.length * 2));
    }
    return this.scratch;
  }

  getNomCapacity(): number {
    return MULTIPLIER * this.numSections * this.sectionSize;
  }

  /** Index of the first item in `items`. */
  begin(): number {
    return this.hra ? this.capacity - this.numItems : 0;
  }

  /** Index past the last item in `items`. */
  end(): number {
    return this.hra ? this.capacity : this.numItems;
  }

  /** Total weight of the items less than (or equal to, if inclusive) the given item. */
  computeWeight(item: T, inclusive: boolean): number {
    if (!this.sorted) this.sort(); // allow sorting as a side effect
    const items = this.items;
    if (items === null) return 0;
    const cmp = this.comparator;
    let lo = this.begin();
    let hi = this.end();
    const begin = lo;
    if (inclusive) {
      // upper bound: first item > item
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cmp(item, items[mid]!) < 0) hi = mid;
        else lo = mid + 1;
      }
    } else {
      // lower bound: first item >= item
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cmp(items[mid]!, item) < 0) lo = mid + 1;
        else hi = mid;
      }
    }
    return (lo - begin) * 2 ** this.lgWeight;
  }

  /** Allocates the initial storage for items, unless the compactor has storage already. */
  reserve(): void {
    if (this.items === null) this.grow(2 * this.getNomCapacity());
  }

  append(item: T): void {
    this.reserve();
    if (this.numItems === this.capacity) this.grow(this.capacity + this.getNomCapacity());
    const i = this.hra ? this.capacity - this.numItems - 1 : this.numItems;
    this.items![i] = item;
    ++this.numItems;
    if (this.numItems > 1) this.sorted = false;
  }

  private grow(newCapacity: number): void {
    const newItems = this.ops.alloc(newCapacity);
    const newI = this.hra ? newCapacity - this.numItems : 0;
    if (this.items !== null) this.ops.copy(this.items, this.begin(), this.end(), newItems, newI);
    this.items = newItems;
    this.capacity = newCapacity;
  }

  private ensureSpace(num: number): void {
    if (num === 0) return; // nothing to add, so an empty compactor stays unallocated
    this.reserve();
    if (this.numItems + num > this.capacity) this.grow(this.numItems + num + this.getNomCapacity());
  }

  merge(other: ReqCompactor<T>): void {
    if (this.lgWeight !== other.lgWeight) throw new Error('weight mismatch');
    this.stateHi = (this.stateHi | other.stateHi) >>> 0;
    this.stateLo = (this.stateLo | other.stateLo) >>> 0;
    while (this.ensureEnoughSections()) {
      // keep growing the number of sections
    }
    const otherNum = other.numItems;
    this.ensureSpace(otherNum);
    this.sort();
    const offset = this.hra ? this.capacity - this.numItems : this.numItems;
    const from = this.hra ? this.begin() - otherNum : this.end();
    const to = from + otherNum;
    if (otherNum > 0) {
      const otherBegin = other.begin();
      this.ops.copy(other.items!, otherBegin, otherBegin + otherNum, this.items!, from);
      if (!other.sorted) this.ops.sortRange(this.items!, from, to, this.comparator);
    }
    if (this.numItems > 0) {
      inplaceMerge(
        this.items!,
        this.hra ? from : this.begin(),
        offset,
        this.hra ? this.end() : to,
        this.comparator,
        this,
      );
    }
    this.numItems += otherNum;
  }

  sort(): void {
    if (!this.sorted) {
      if (this.items !== null) this.ops.sortRange(this.items, this.begin(), this.end(), this.comparator);
      this.sorted = true;
    }
  }

  /**
   * Compacts part of this compactor into the next one.
   * @returns the number of items promoted (and removed from the retained count); the change of the
   *   nominal capacity is left in `lastNomCapacityDelta`
   */
  compact(next: ReqCompactor<T>): number {
    const startingNomCapacity = this.getNomCapacity();
    // choose a part of the buffer to compact
    const secsToCompact = Math.min(this.trailingOnesOfState() + 1, this.numSections);
    let nonCompact = this.getNomCapacity() / 2 + (this.numSections - secsToCompact) * this.sectionSize;
    // make compacted region even
    if (((this.numItems - nonCompact) & 1) === 1) ++nonCompact;
    const low = this.hra ? 0 : nonCompact;
    const high = this.hra ? this.numItems - nonCompact : this.numItems;
    if (high - low < 2) throw new Error('compaction range error');

    if ((this.stateLo & 1) === 1)
      this.coin = !this.coin; // for odd flip coin
    else this.coin = randomBit(this.random) === 1; // random coin flip

    const num = (high - low) / 2;
    next.ensureSpace(num);
    const nextMiddle = this.hra ? next.begin() : next.end();
    const nextEmpty = this.hra ? next.begin() - num : next.end();
    // promote evens or odds
    const src = this.items!;
    const dst = next.items!;
    const begin = this.begin();
    let d = nextEmpty;
    for (let i = begin + low + (this.coin ? 1 : 0); i < begin + high; i += 2) dst[d++] = src[i]!;
    next.numItems += num;
    inplaceMerge(dst, next.begin(), nextMiddle, next.end(), next.comparator, next);
    this.numItems -= high - low;

    this.incrementState();
    this.ensureEnoughSections();
    this.lastNomCapacityDelta = this.getNomCapacity() - startingNomCapacity;
    return num;
  }

  private trailingOnesOfState(): number {
    if (this.stateLo === 0xffffffff) return 32 + ctz32(~this.stateHi >>> 0);
    return ctz32(~this.stateLo >>> 0);
  }

  private incrementState(): void {
    this.stateLo = (this.stateLo + 1) >>> 0;
    if (this.stateLo === 0) this.stateHi = (this.stateHi + 1) >>> 0;
  }

  /** state >= 2^e */
  private stateAtLeastPow2(e: number): boolean {
    if (e >= 64) return false;
    if (e >= 32) return this.stateHi >= 2 ** (e - 32);
    return this.stateHi > 0 || this.stateLo >= 2 ** e;
  }

  private ensureEnoughSections(): boolean {
    const ssr = Math.fround(this.sectionSizeRaw / SQRT2_F);
    const ne = nearestEven(ssr);
    if (this.stateAtLeastPow2(this.numSections - 1) && this.sectionSize > REQ_MIN_K && ne >= REQ_MIN_K) {
      this.sectionSizeRaw = ssr;
      this.sectionSize = ne;
      this.numSections = (this.numSections << 1) & 0xff;
      if (this.capacity < 2 * this.getNomCapacity()) this.grow(2 * this.getNomCapacity());
      return true;
    }
    return false;
  }

  /** Serialized size of this compactor (header and items). */
  serializedSizeBytes(serde: SerDe<T> | undefined): number {
    let size = REQ_COMPACTOR_HEADER_BYTES;
    if (this.ops.fixedItemSize > 0) return size + this.ops.fixedItemSize * this.numItems;
    const end = this.end();
    for (let i = this.begin(); i < end; i++) size += this.ops.sizeOf(this.items![i]!, serde);
    return size;
  }

  serialize(out: ByteWriter, serde: SerDe<T> | undefined): void {
    out.u32(this.stateLo);
    out.u32(this.stateHi);
    out.f32(this.sectionSizeRaw);
    out.u8(this.lgWeight);
    out.u8(this.numSections);
    out.u16(0); // padding
    out.u32(this.numItems);
    if (this.numItems > 0) this.ops.write(out, this.items!, this.begin(), this.end(), serde);
  }

  /** Reads a compactor with a header (the compactor at the given level of a sketch with parameter k). */
  static deserialize<T>(
    input: ByteReader,
    serde: SerDe<T> | undefined,
    comparator: Comparator<T>,
    ops: ItemOps<T>,
    random: RandomSource,
    sorted: boolean,
    hra: boolean,
    k: number,
    level: number,
  ): ReqCompactor<T> {
    input.need(REQ_COMPACTOR_HEADER_BYTES, 'REQ compactor header');
    const stateLo = input.u32();
    const stateHi = input.u32();
    const sectionSizeRaw = input.f32();
    const lgWeight = input.u8();
    const numSections = input.u8();
    input.skip(2); // padding
    const numItems = input.u32();
    checkHeader(k, level, lgWeight, sectionSizeRaw, numSections);
    const items = readItems(input, serde, ops, numItems);
    return ReqCompactor.restore(
      hra,
      lgWeight,
      sorted,
      sectionSizeRaw,
      numSections,
      stateHi,
      stateLo,
      items,
      numItems,
      comparator,
      ops,
      random,
    );
  }

  /** Reads the raw items of a sketch with few items (no compactor header). */
  static deserializeRaw<T>(
    input: ByteReader,
    serde: SerDe<T> | undefined,
    comparator: Comparator<T>,
    ops: ItemOps<T>,
    random: RandomSource,
    sorted: boolean,
    k: number,
    numItems: number,
    hra: boolean,
  ): ReqCompactor<T> {
    const items = readItems(input, serde, ops, numItems);
    return ReqCompactor.restore(
      hra,
      0,
      sorted,
      Math.fround(k),
      REQ_INIT_NUM_SECTIONS,
      0,
      0,
      items,
      numItems,
      comparator,
      ops,
      random,
    );
  }
}

function readItems<T>(
  input: ByteReader,
  serde: SerDe<T> | undefined,
  ops: ItemOps<T>,
  num: number,
): ItemBuffer<T> {
  if (ops.fixedItemSize > 0) input.need(num * ops.fixedItemSize, 'REQ items');
  else if (num > input.remaining) {
    throw new SketchFormatError(`number of items ${num} exceeds the remaining ${input.remaining} bytes`);
  }
  const items = ops.alloc(num);
  if (num > 0) ops.read(input, num, items, 0, serde);
  return items;
}

function checkHeader(
  k: number,
  level: number,
  lgWeight: number,
  sectionSizeRaw: number,
  numSections: number,
): void {
  // the sketch creates the compactor at level h with lgWeight h
  if (lgWeight !== level) {
    throw new SketchFormatError(`Possible corruption: compactor ${level} has lg_weight ${lgWeight}`);
  }
  // the section size starts at k and shrinks to no less than MIN_K
  // (the first check is false for NaN and keeps nearestEven() in range)
  const sectionSize = sectionSizeRaw > 0 && sectionSizeRaw <= k + 1 ? nearestEven(sectionSizeRaw) : 0;
  if (sectionSize < REQ_MIN_K || sectionSize > k) {
    throw new SketchFormatError(
      `Possible corruption: section size ${sectionSizeRaw} is out of range for k ${k}`,
    );
  }
  // the number of sections starts at 3 and doubles, and must keep 1 << (numSections - 1) defined;
  // the limit uses the raw section size: when that has shrunk to 3, the even section size is 4 and can exceed it
  const roundedSectionSize = Math.round(sectionSizeRaw);
  if (numSections < 1 || numSections > 64 || roundedSectionSize * numSections > k * k) {
    throw new SketchFormatError(
      `Possible corruption: number of sections ${numSections} is out of range for section size ${sectionSizeRaw} and k ${k}`,
    );
  }
}
