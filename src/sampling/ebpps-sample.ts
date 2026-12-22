/*
 * Internal sample state of the EBPPS sketch.
 * Ported from C++ sampling/include/ebpps_sample{,_impl}.hpp (Jon Malkin), with reference to Java
 * org.apache.datasketches.sampling.EbppsItemsSample.
 */

import type { RandomSource } from '../common/random';
import { nextInt } from './sampling-util';

/** Fractional part of a non-negative number (C++ `std::modf`). */
export function fracPart(x: number): number {
  return x - Math.trunc(x);
}

/**
 * @internal A sample with an expected size C: floor(C) full items plus an optional partial item
 * that is included with probability frac(C).
 */
export class EbppsSample<T> {
  c = 0.0; // Current sample size, including fractional part
  data: T[] = []; // full items
  partialItem: T | undefined = undefined;
  hasPartial = false;
  private readonly random: RandomSource;

  /** Creates an empty sample drawing randomness from `random`. */
  constructor(random: RandomSource) {
    this.random = random;
  }

  /** Creates a sample with the given state (used by deserialization and tests). */
  static fromState<T>(
    random: RandomSource,
    data: T[],
    partial: { item: T } | null,
    c: number,
  ): EbppsSample<T> {
    const s = new EbppsSample<T>(random);
    s.data = data;
    s.c = c;
    if (partial !== null) {
      s.partialItem = partial.item;
      s.hasPartial = true;
    }
    return s;
  }

  /** Returns a copy of the sample (items are shared). */
  copy(random: RandomSource = this.random): EbppsSample<T> {
    const s = new EbppsSample<T>(random);
    s.c = this.c;
    s.data = this.data.slice();
    s.partialItem = this.partialItem;
    s.hasPartial = this.hasPartial;
    return s;
  }

  /** Used instead of a single-item constructor for update/merge calls. */
  replaceContent(item: T, theta: number): void {
    this.c = theta;
    this.data.length = 0;
    this.clearPartial();
    if (theta === 1.0) {
      this.data.push(item);
    } else {
      this.setPartial(item);
    }
  }

  /** Empties the sample. */
  reset(): void {
    this.c = 0.0;
    this.clearPartial();
    this.data.length = 0;
  }

  /** Returns a random realization of the sample: the full items plus the partial item w.p. frac(C). */
  getSample(): T[] {
    const cFrac = fracPart(this.c);
    const includePartial = this.random.nextDouble() < cFrac;
    const result = this.data.slice();
    if (includePartial && this.hasPartial) result.push(this.partialItem as T);
    return result;
  }

  /** Decides (randomly) whether an iteration includes the partial item. */
  drawUsePartial(): boolean {
    return this.random.nextDouble() < fracPart(this.c);
  }

  /** Number of full items plus the partial item, if any. */
  getNumRetainedItems(): number {
    return this.data.length + (this.hasPartial ? 1 : 0);
  }

  /** Keeps the sample within the sketch's maximum size after rounding or merging. */
  limit(maxSize: number): void {
    if (this.c <= maxSize) return;
    if (this.data.length === maxSize && this.c - maxSize <= 4 * Number.EPSILON * maxSize) {
      this.c = maxSize;
      this.clearPartial();
      return;
    }
    this.downsample(maxSize / this.c);
    if (this.data.length < maxSize && this.hasPartial) this.data.push(this.partialItem as T);
    if (this.data.length > maxSize) this.subsample(maxSize);
    this.clearPartial();
    this.c = maxSize;
  }

  /** Scales the expected sample size C by `theta` (< 1), keeping inclusion probabilities proportional. */
  downsample(theta: number): void {
    if (theta >= 1.0) return;

    const newC = theta * this.c;
    const newCInt = Math.trunc(newC);
    const newCFrac = newC - newCInt;
    const cInt = Math.trunc(this.c);
    const cFrac = this.c - cInt;

    if (newCInt === 0.0) {
      // no full items retained
      if (this.random.nextDouble() >= cFrac / this.c) this.swapWithPartial();
      this.data.length = 0;
    } else if (newCInt === cInt) {
      // no items deleted
      if (this.random.nextDouble() >= (1 - theta * cFrac) / (1 - newCFrac)) this.swapWithPartial();
    } else if (this.random.nextDouble() < theta * cFrac) {
      // subsample data in random order; last item is partial
      // create sample size newCInt then swapWithPartial()
      this.subsample(newCInt);
      this.swapWithPartial();
    } else {
      // create sample size newCInt + 1 then moveOneToPartial()
      this.subsample(newCInt + 1);
      this.moveOneToPartial();
    }

    if (newC === newCInt) this.clearPartial();
    this.c = newC;
  }

  /** Adds the items of `other` (C values add up), resolving the two partial items randomly. */
  merge(other: EbppsSample<T>): void {
    if (other.c === 0) return;
    if (this.c + other.c === this.c) {
      // The incoming fraction is too small to change C at its current precision. Keep the
      // sample size consistent while allowing the incoming item to replace an existing one.
      if (other.hasPartial) {
        if (this.hasPartial) {
          const fraction = other.c / (fracPart(this.c) + other.c);
          if (this.random.nextDouble() < fraction) this.setPartial(other.partialItem as T);
        } else if (this.data.length > 0 && this.random.nextDouble() < other.c) {
          this.data[nextInt(this.random, this.data.length)] = other.partialItem as T;
        }
      }
      return;
    }
    const cInt = Math.trunc(this.c);
    const cFrac = this.c - cInt;
    const otherCFrac = fracPart(other.c);

    // update c here but do NOT recompute fractional part yet
    this.c += other.c;

    for (let i = 0; i < other.data.length; ++i) this.data.push(other.data[i]!);

    // This modifies the original algorithm slightly due to numeric precision issues.
    // Specifically, the test if cFrac + otherCFrac == 1.0 happens before tests for < 1.0 or
    // > 1.0 and can also be triggered if c == floor(c) (the updated value of c, not the input).
    //
    // We can still run into issues where cFrac + otherCFrac == epsilon and the first case would
    // have ideally triggered. As a result, we must check if the partial item exists before
    // adding to the data vector.
    if (cFrac === 0.0 && otherCFrac === 0.0) {
      this.clearPartial();
    } else if (cFrac + otherCFrac === 1.0 || this.c === Math.floor(this.c)) {
      if (this.random.nextDouble() < cFrac) {
        if (this.hasPartial) this.data.push(this.partialItem as T);
      } else if (other.hasPartial) {
        this.data.push(other.partialItem as T);
      }
      this.clearPartial();
    } else if (cFrac + otherCFrac < 1.0) {
      if (this.random.nextDouble() >= cFrac / (cFrac + otherCFrac)) {
        this.setPartial(other.partialItem as T);
      }
    } else {
      // cFrac + otherCFrac > 1
      if (this.random.nextDouble() < (1 - cFrac) / (1 - cFrac + (1 - otherCFrac))) {
        this.data.push(other.partialItem as T);
      } else {
        this.data.push(this.partialItem as T);
        this.clearPartial();
        this.setPartial(other.partialItem as T);
      }
    }
  }

  private subsample(numSamples: number): void {
    // we can perform a Fisher-Yates style shuffle, stopping after numSamples points since
    // subsequent swaps would only be between items after numSamples.
    if (numSamples === this.data.length) return;
    const d = this.data;
    const dataLen = d.length;
    for (let i = 0; i < numSamples; ++i) {
      const j = i + nextInt(this.random, dataLen - i);
      const tmp = d[i]!;
      d[i] = d[j]!;
      d[j] = tmp;
    }
    d.length = numSamples;
  }

  private setPartial(item: T): void {
    this.partialItem = item;
    this.hasPartial = true;
  }

  private clearPartial(): void {
    this.partialItem = undefined;
    this.hasPartial = false;
  }

  private moveOneToPartial(): void {
    const d = this.data;
    const idx = nextInt(this.random, d.length);
    // swap selected item to end so we can delete it easily
    const lastIdx = d.length - 1;
    if (idx !== lastIdx) {
      const tmp = d[idx]!;
      d[idx] = d[lastIdx]!;
      d[lastIdx] = tmp;
    }
    this.setPartial(d[lastIdx]!);
    d.pop();
  }

  private swapWithPartial(): void {
    if (this.hasPartial) {
      const idx = nextInt(this.random, this.data.length);
      const tmp = this.data[idx]!;
      this.data[idx] = this.partialItem as T;
      this.partialItem = tmp;
    } else {
      this.moveOneToPartial();
    }
  }

  /** Lists the full items and the partial item (C++ `ebpps_sample::to_string`). */
  toString(): string {
    let s = '   sample:\n';
    this.data.forEach((item, idx) => {
      s += `\t${idx}:\t${String(item)}\n`;
    });
    s += `   partial: ${this.hasPartial ? String(this.partialItem) : 'NULL'}\n`;
    return s;
  }
}
