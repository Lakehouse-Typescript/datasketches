/*
 * Exception table of the HLL_4 sketch: an open-addressing hash map from slot number to the
 * register value of slots whose value does not fit in 4 bits relative to curMin.
 * Ported from datasketches-cpp hll/include/AuxHashMap-internal.hpp
 * (Java: org.apache.datasketches.hll.HeapAuxHashMap).
 */

import { ByteReader, SketchFormatError } from '../common/byte-io';
import {
  EMPTY,
  HllMode,
  RESIZE_DENOM,
  RESIZE_NUMER,
  computeLgArrInts,
  getLow26,
  getValue,
  pair,
} from './hll-util';

/** @internal */
export class AuxHashMap {
  readonly lgConfigK: number;
  lgAuxArrInts: number;
  auxCount: number;
  entries: Uint32Array;

  constructor(lgAuxArrInts: number, lgConfigK: number) {
    this.lgConfigK = lgConfigK;
    this.lgAuxArrInts = lgAuxArrInts;
    this.auxCount = 0;
    this.entries = new Uint32Array(1 << lgAuxArrInts);
  }

  /** Deep copy. */
  copy(): AuxHashMap {
    const c = new AuxHashMap(0, this.lgConfigK);
    c.lgAuxArrInts = this.lgAuxArrInts;
    c.auxCount = this.auxCount;
    c.entries = this.entries.slice();
    return c;
  }

  /**
   * Reads an aux map image that follows the HLL_4 register array.
   * Compact images hold `auxCount` pairs; updatable images hold the whole hash table.
   */
  static deserialize(
    reader: ByteReader,
    lgConfigK: number,
    auxCount: number,
    lgAuxArrInts: number,
    srcCompact: boolean,
  ): AuxHashMap {
    const configKmask = (1 << lgConfigK) - 1;
    let map: AuxHashMap;
    try {
      if (srcCompact) {
        // early compact versions didn't use the LgArr byte, so ignore it
        reader.need(auxCount * 4, 'AuxHashMap image');
        map = new AuxHashMap(computeLgArrInts(HllMode.HLL, auxCount, lgConfigK), lgConfigK);
        for (let i = 0; i < auxCount; i++) {
          const p = reader.u32();
          map.mustAdd(getLow26(p) & configKmask, getValue(p));
        }
      } else {
        if (lgAuxArrInts > 26) {
          throw new SketchFormatError(`Invalid AuxHashMap size exponent: ${lgAuxArrInts}`);
        }
        const itemsToRead = 1 << lgAuxArrInts;
        reader.need(itemsToRead * 4, 'AuxHashMap image');
        map = new AuxHashMap(lgAuxArrInts, lgConfigK);
        for (let i = 0; i < itemsToRead; i++) {
          const p = reader.u32();
          if (p === EMPTY) continue;
          map.mustAdd(getLow26(p) & configKmask, getValue(p));
        }
      }
    } catch (e) {
      if (e instanceof SketchFormatError) throw e;
      throw new SketchFormatError(`Corrupt AuxHashMap: ${(e as Error).message}`);
    }
    if (map.auxCount !== auxCount) {
      throw new SketchFormatError('Deserialized AuxHashMap has wrong number of entries');
    }
    return map;
  }

  /** Size of the compact image in bytes. */
  getCompactSizeBytes(): number {
    return this.auxCount << 2;
  }

  /** Size of the updatable image in bytes. */
  getUpdatableSizeBytes(): number {
    return 4 << this.lgAuxArrInts;
  }

  /** Adds a new slot. @throws Error if the slot is already present */
  mustAdd(slotNo: number, value: number): void {
    const index = AuxHashMap.find(this.entries, this.lgAuxArrInts, this.lgConfigK, slotNo);
    const entryPair = pair(slotNo, value);
    if (index >= 0) {
      throw new Error(`Found a slotNo that should not be there: SlotNo: ${slotNo}, Value: ${value}`);
    }
    this.entries[~index] = entryPair;
    ++this.auxCount;
    this.checkGrow();
  }

  /** Returns the value of a slot. @throws Error if the slot is not present */
  mustFindValueFor(slotNo: number): number {
    const index = AuxHashMap.find(this.entries, this.lgAuxArrInts, this.lgConfigK, slotNo);
    if (index >= 0) return getValue(this.entries[index]!);
    throw new Error(`slotNo not found: ${slotNo}`);
  }

  /** Replaces the value of a slot. @throws Error if the slot is not present */
  mustReplace(slotNo: number, value: number): void {
    const index = AuxHashMap.find(this.entries, this.lgAuxArrInts, this.lgConfigK, slotNo);
    if (index >= 0) {
      this.entries[index] = pair(slotNo, value);
      return;
    }
    throw new Error(`Pair not found: SlotNo: ${slotNo}, Value: ${value}`);
  }

  private checkGrow(): void {
    if (RESIZE_DENOM * this.auxCount > RESIZE_NUMER * (1 << this.lgAuxArrInts)) {
      this.growAuxSpace();
    }
  }

  private growAuxSpace(): void {
    const configKmask = (1 << this.lgConfigK) - 1;
    const newLgAuxArrInts = this.lgAuxArrInts + 1;
    const entriesNew = new Uint32Array(1 << newLgAuxArrInts);
    const old = this.entries;
    for (let i = 0; i < old.length; i++) {
      const fetched = old[i]!;
      if (fetched !== EMPTY) {
        const idx = AuxHashMap.find(entriesNew, newLgAuxArrInts, this.lgConfigK, fetched & configKmask);
        entriesNew[~idx] = fetched;
      }
    }
    this.entries = entriesNew;
    this.lgAuxArrInts = newLgAuxArrInts;
  }

  /**
   * Searches for an empty entry or the entry of slotNo. Returns the index of the matching entry,
   * or the one's complement of the index of the empty entry found.
   * @throws Error if the table is full and the slot is not present
   */
  static find(auxArr: Uint32Array, lgAuxArrInts: number, lgConfigK: number, slotNo: number): number {
    const auxArrMask = (1 << lgAuxArrInts) - 1;
    const configKmask = (1 << lgConfigK) - 1;
    let probe = slotNo & auxArrMask;
    const loopIndex = probe;
    do {
      const arrVal = auxArr[probe]!;
      if (arrVal === EMPTY) return ~probe;
      if (slotNo === (arrVal & configKmask)) return probe;
      const stride = (slotNo >>> lgAuxArrInts) | 1;
      probe = (probe + stride) & auxArrMask;
    } while (probe !== loopIndex);
    throw new Error('Key not found and no empty slots!');
  }
}
