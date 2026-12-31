/*
 * Hash map of 64-bit integer keys to counts with a reverse purge operation.
 * Port of Java `org.apache.datasketches.frequencies.ReversePurgeLongHashMap`, followed exactly
 * (probing, resizing, purging, iteration and serialization order) so that FrequentLongsSketch
 * images are byte-identical with Java.
 *
 * Keys are stored as two Uint32Arrays (high and low words of the two's complement value),
 * counts in a Float64Array and probe distances in a Uint16Array.
 */

import { SketchFormatError } from '../common/byte-io';
import { fmix64Low, iterationStride, selectKth } from './reverse-purge-hash-map';

const LOAD_FACTOR = 0.75;
const DRIFT_LIMIT = 1024; // used only in stress testing

/** Signed decimal string of a 64-bit two's complement value (hi, lo). @internal */
export function int64ToString(hi: number, lo: number): string {
  return BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo)).toString();
}

/** @internal */
export class ReversePurgeLongHashMap {
  private lgLength: number;
  private loadThreshold: number;
  private keyHi: Uint32Array;
  private keyLo: Uint32Array;
  private values: Float64Array;
  private states: Uint16Array;
  private numActive = 0;

  /** @param mapSize a power of 2 */
  constructor(mapSize: number) {
    if (!Number.isInteger(mapSize) || mapSize < 1 || (mapSize & (mapSize - 1)) !== 0 || mapSize > 2 ** 30) {
      throw new RangeError(`mapSize must be a power of 2, got ${mapSize}`);
    }
    this.lgLength = 31 - Math.clz32(mapSize);
    this.loadThreshold = Math.floor(mapSize * LOAD_FACTOR);
    this.keyHi = new Uint32Array(mapSize);
    this.keyLo = new Uint32Array(mapSize);
    this.values = new Float64Array(mapSize);
    this.states = new Uint16Array(mapSize);
  }

  static getLoadFactor(): number {
    return LOAD_FACTOR;
  }

  isActive(probe: number): boolean {
    return this.states[probe]! > 0;
  }

  /** Count of the key, or 0 if absent. */
  get(hi: number, lo: number): number {
    const probe = this.hashProbe(hi, lo);
    return this.states[probe]! > 0 ? this.values[probe]! : 0;
  }

  /** Adds `amount` to the key's count, inserting the key if absent (no resize or purge). */
  adjustOrPutValue(hi: number, lo: number, amount: number): void {
    const mask = this.keyHi.length - 1;
    let probe = fmix64Low(hi, lo) & mask;
    let drift = 1;
    const states = this.states;
    while (states[probe] !== 0 && (this.keyHi[probe] !== hi || this.keyLo[probe] !== lo)) {
      probe = (probe + 1) & mask;
      drift++;
      if (drift >= DRIFT_LIMIT) throw new Error(`drift: ${drift} >= DRIFT_LIMIT`);
    }
    if (states[probe] === 0) {
      this.keyHi[probe] = hi;
      this.keyLo[probe] = lo;
      this.values[probe] = amount;
      states[probe] = drift;
      this.numActive++;
    } else {
      this.values[probe]! += amount;
    }
  }

  /** Deletes every entry with a count of 0 or less. */
  keepOnlyPositiveCounts(): void {
    const states = this.states;
    const len = states.length;
    // starting from the back, find the first empty cell, a boundary between clusters
    let firstProbe = len - 1;
    while (states[firstProbe]! > 0) firstProbe--;
    for (let probe = firstProbe; probe-- > 0;) {
      if (states[probe]! > 0 && this.values[probe]! <= 0) {
        this.hashDelete(probe);
        this.numActive--;
      }
    }
    // now the first cluster that was skipped
    for (let probe = len; probe-- > firstProbe;) {
      if (states[probe]! > 0 && this.values[probe]! <= 0) {
        this.hashDelete(probe);
        this.numActive--;
      }
    }
  }

  /** Adds `amount` to every count. */
  adjustAllValuesBy(amount: number): void {
    const v = this.values;
    for (let i = v.length; i-- > 0;) v[i]! += amount;
  }

  /** Rebuilds the map with a new size (a power of 2), inserting the entries in index order. */
  resize(newSize: number): void {
    const oldHi = this.keyHi;
    const oldLo = this.keyLo;
    const oldValues = this.values;
    const oldStates = this.states;
    this.keyHi = new Uint32Array(newSize);
    this.keyLo = new Uint32Array(newSize);
    this.values = new Float64Array(newSize);
    this.states = new Uint16Array(newSize);
    this.loadThreshold = Math.floor(newSize * LOAD_FACTOR);
    this.lgLength = 31 - Math.clz32(newSize);
    this.numActive = 0;
    for (let i = 0; i < oldStates.length; i++) {
      if (oldStates[i]! > 0) this.adjustOrPutValue(oldHi[i]!, oldLo[i]!, oldValues[i]!);
    }
  }

  getLength(): number {
    return this.keyHi.length;
  }

  getLgLength(): number {
    return this.lgLength;
  }

  getCapacity(): number {
    return this.loadThreshold;
  }

  getNumActive(): number {
    return this.numActive;
  }

  /**
   * Subtracts the median of the first `min(sampleSize, numActive)` counts (in index order) and
   * removes the non-positive entries. Returns the median.
   */
  purge(sampleSize: number, samples: Float64Array): number {
    const limit = Math.min(sampleSize, this.numActive);
    let numSamples = 0;
    let i = 0;
    while (numSamples < limit) {
      if (this.states[i]! > 0) samples[numSamples++] = this.values[i]!;
      i++;
    }
    const val = selectKth(samples, numSamples, Math.floor(limit / 2));
    this.adjustAllValuesBy(-val);
    this.keepOnlyPositiveCounts();
    return val;
  }

  private hashDelete(deleteProbe: number): void {
    const states = this.states;
    states[deleteProbe] = 0;
    let drift = 1;
    const mask = states.length - 1;
    let probe = (deleteProbe + drift) & mask;
    while (states[probe] !== 0) {
      if (states[probe]! > drift) {
        this.keyHi[deleteProbe] = this.keyHi[probe]!;
        this.keyLo[deleteProbe] = this.keyLo[probe]!;
        this.values[deleteProbe] = this.values[probe]!;
        states[deleteProbe] = states[probe]! - drift;
        states[probe] = 0;
        drift = 0;
        deleteProbe = probe;
      }
      probe = (probe + 1) & mask;
      drift++;
      if (drift >= DRIFT_LIMIT) throw new Error(`drift: ${drift} >= DRIFT_LIMIT`);
    }
  }

  private hashProbe(hi: number, lo: number): number {
    const mask = this.keyHi.length - 1;
    let probe = fmix64Low(hi, lo) & mask;
    while (this.states[probe]! > 0 && (this.keyHi[probe] !== hi || this.keyLo[probe] !== lo)) {
      probe = (probe + 1) & mask;
    }
    return probe;
  }

  /** Active indices in index order (Java `getActiveKeys` / `getActiveValues` order). */
  linearIndices(): Uint32Array {
    const out = new Uint32Array(this.numActive);
    let j = 0;
    for (let i = 0; i < this.states.length; i++) if (this.states[i]! > 0) out[j++] = i;
    return out;
  }

  /** Visits active slots in Java order, taking golden-ratio strides from index 0. */
  forEachActiveIndex(visit: (index: number) => void): void {
    const states = this.states;
    const mask = states.length - 1;
    const stride = iterationStride(this.lgLength);
    let i = 0;
    for (let count = 0; count < this.numActive;) {
      if (states[i]! > 0) {
        visit(i);
        count++;
      }
      i = (i + stride) & mask;
    }
  }

  iterationIndices(): Uint32Array {
    const out = new Uint32Array(this.numActive);
    let count = 0;
    this.forEachActiveIndex((index) => {
      out[count++] = index;
    });
    return out;
  }

  keyHiAt(i: number): number {
    return this.keyHi[i]!;
  }

  keyLoAt(i: number): number {
    return this.keyLo[i]!;
  }

  valueAt(i: number): number {
    return this.values[i]!;
  }

  stateAt(i: number): number {
    return this.states[i]!;
  }

  /** Java `serializeToString`: "numActive,length," then "key,value," for each entry in index order. */
  serializeToString(): string {
    const parts: string[] = [`${this.numActive},${this.keyHi.length},`];
    for (let i = 0; i < this.states.length; i++) {
      if (this.states[i] !== 0)
        parts.push(`${int64ToString(this.keyHi[i]!, this.keyLo[i]!)},${this.values[i]},`);
    }
    return parts.join('');
  }

  /**
   * Java `deserializeFromStringArray`: a map of the given length holding the given (key, value)
   * tokens, starting at `tokens[start]` = numActive.
   */
  static fromTokens(tokens: string[], start: number): ReversePurgeLongHashMap {
    const numActive = parseIntToken(tokens[start]);
    const length = parseIntToken(tokens[start + 1]);
    let map: ReversePurgeLongHashMap;
    try {
      map = new ReversePurgeLongHashMap(length);
    } catch {
      throw new SketchFormatError(`Possible Corruption: map length must be a power of 2: ${length}`);
    }
    let j = start + 2;
    for (let i = 0; i < numActive; i++) {
      const key = parseLongToken(tokens[j++]);
      const value = parseIntToken(tokens[j++]);
      const u = BigInt.asUintN(64, key);
      map.adjustOrPutValue(Number(u >> 32n), Number(u & 0xffffffffn), value);
      if (map.numActive > map.loadThreshold) {
        throw new SketchFormatError('Possible Corruption: too many items for the map length');
      }
    }
    return map;
  }

  /** Java `toString` of the map. */
  toString(): string {
    const pad = (s: string | number, w: number): string => String(s).padStart(w);
    let s = 'ReversePurgeLongHashMap:\n';
    s += `  ${pad('Index', 12)}:${pad('States', 11)}${pad('Values', 20)} Keys\n`;
    for (let i = 0; i < this.states.length; i++) {
      if (this.states[i]! <= 0) continue;
      s += `  ${pad(i, 12)}:${pad(this.states[i]!, 11)}${pad(this.values[i]!, 20)} ${int64ToString(this.keyHi[i]!, this.keyLo[i]!)}\n`;
    }
    return s;
  }
}

/** Parses a decimal Java int/long token that must fit in a safe integer. @internal */
export function parseIntToken(token: string | undefined): number {
  if (token === undefined || !/^[-+]?\d+$/.test(token)) {
    throw new SketchFormatError(`Possible Corruption: invalid number: ${String(token)}`);
  }
  const v = Number(token);
  if (!Number.isSafeInteger(v))
    throw new SketchFormatError(`Possible Corruption: number out of range: ${token}`);
  return v;
}

/** Parses a decimal Java long token. @internal */
export function parseLongToken(token: string | undefined): bigint {
  if (token === undefined || !/^[-+]?\d+$/.test(token)) {
    throw new SketchFormatError(`Possible Corruption: invalid number: ${String(token)}`);
  }
  const v = BigInt(token);
  if (v < -(2n ** 63n) || v >= 2n ** 63n)
    throw new SketchFormatError(`Possible Corruption: long out of range: ${token}`);
  return v;
}
