/*
 * KLL sketch helper functions: level capacities, random halving, merging of sorted runs and the
 * general compression used when merging sketches.
 * Ported from datasketches-cpp kll/include/kll_helper.hpp and kll_helper_impl.hpp
 * (cross-checked with datasketches-java kll/KllHelper.java).
 */

import type { Comparator } from '../common/comparator';
import { randomBit, type RandomSource } from '../common/random';
import type { ItemBuffer } from './item-ops';

/** Default value of parameter K. */
export const KLL_DEFAULT_K = 200;
/** Minimum buffer width (parameter M). */
export const KLL_DEFAULT_M = 8;
/** Minimum value of parameter K. */
export const KLL_MIN_K = KLL_DEFAULT_M;
/** Maximum value of parameter K. */
export const KLL_MAX_K = 65535;

// 3^0 .. 3^30 and 2^0 .. 2^30, all exactly representable as doubles
const POWERS_OF_THREE = new Float64Array(31);
const POWERS_OF_TWO = new Float64Array(31);
POWERS_OF_THREE[0] = POWERS_OF_TWO[0] = 1;
for (let i = 1; i <= 30; i++) {
  POWERS_OF_THREE[i] = POWERS_OF_THREE[i - 1]! * 3;
  POWERS_OF_TWO[i] = POWERS_OF_TWO[i - 1]! * 2;
}

/** True if the value is even. @internal */
export function isEven(value: number): boolean {
  return (value & 1) === 0;
}

/** True if the value is odd. @internal */
export function isOdd(value: number): boolean {
  return (value & 1) === 1;
}

/**
 * floor(log2(numer / denom)) for numer, denom >= 1 (0 if denom > numer).
 * Matches C++ `kll_helper::floor_of_log2_of_fraction` for values up to 2^53.
 * @internal
 */
export function floorOfLog2OfFraction(numer: number, denom: number): number {
  if (denom > numer) return 0;
  let count = 0;
  for (;;) {
    // denom * 2 > numer
    if (denom > Math.floor(numer / 2)) return count;
    denom *= 2;
    count++;
  }
}

/** Upper bound on the number of levels of a sketch of stream length n. @internal */
export function ubOnNumLevels(n: number): number {
  if (n === 0) return 1;
  return 1 + floorOfLog2OfFraction(n, 1);
}

/** Nominal capacity of k scaled by (2/3)^depth, rounded. @internal */
export function intCapAuxAux(k: number, depth: number): number {
  if (depth > 30) throw new Error('depth > 30');
  const twok = k * 2; // for rounding, we pre-multiply by 2
  const tmp = Math.floor((twok * POWERS_OF_TWO[depth]!) / POWERS_OF_THREE[depth]!);
  const result = Math.floor((tmp + 1) / 2); // then here we add 1 and divide by 2
  if (result > k) throw new Error('result > k');
  return result;
}

/** @internal */
export function intCapAux(k: number, depth: number): number {
  if (depth > 60) throw new Error('depth > 60');
  if (depth <= 30) return intCapAuxAux(k, depth);
  const half = Math.floor(depth / 2);
  const rest = depth - half;
  const tmp = intCapAuxAux(k, half);
  return intCapAuxAux(tmp, rest);
}

/** Capacity of the level at the given height in a sketch with numLevels levels. @internal */
export function levelCapacity(k: number, numLevels: number, height: number, minWid: number): number {
  if (height >= numLevels) throw new Error('height >= numLevels');
  const depth = numLevels - height - 1;
  return Math.max(minWid, intCapAux(k, depth));
}

/** Total capacity (sum of the level capacities) of a sketch with numLevels levels. @internal */
export function computeTotalCapacity(k: number, m: number, numLevels: number): number {
  let total = 0;
  for (let h = 0; h < numLevels; h++) total += levelCapacity(k, numLevels, h, m);
  return total;
}

/** Total weight of the items described by the level boundaries. @internal */
export function sumTheSampleWeights(numLevels: number, levels: ArrayLike<number>): number {
  let total = 0;
  let weight = 1;
  for (let lvl = 0; lvl < numLevels; lvl++) {
    total += weight * (levels[lvl + 1]! - levels[lvl]!);
    weight *= 2;
  }
  return total;
}

/** Keeps a random half of `buf[start, start + length)` in its lower half. @internal */
export function randomlyHalveDown<T>(
  buf: ItemBuffer<T>,
  start: number,
  length: number,
  random: RandomSource,
): void {
  if (!isEven(length)) throw new Error('length must be even');
  const halfLength = length / 2;
  const offset = randomBit(random);
  let j = start + offset;
  for (let i = start; i < start + halfLength; i++) {
    if (i !== j) buf[i] = buf[j]!;
    j += 2;
  }
}

/** Keeps a random half of `buf[start, start + length)` in its upper half. @internal */
export function randomlyHalveUp<T>(
  buf: ItemBuffer<T>,
  start: number,
  length: number,
  random: RandomSource,
): void {
  if (!isEven(length)) throw new Error('length must be even');
  const halfLength = length / 2;
  const offset = randomBit(random);
  let j = start + length - 1 - offset;
  for (let i = start + length - 1; i >= start + halfLength; i--) {
    if (i !== j) buf[i] = buf[j]!;
    j -= 2;
  }
}

/**
 * Merges the sorted runs `buf[startA, startA + lenA)` and `buf[startB, startB + lenB)` into
 * `buf[startC, startC + lenA + lenB)` within the same buffer (the destination may overlap the sources
 * as in the reference implementation).
 * @internal
 */
export function mergeSortedArrays<T>(
  buf: ItemBuffer<T>,
  startA: number,
  lenA: number,
  startB: number,
  lenB: number,
  startC: number,
  comparator: Comparator<T>,
): void {
  const lenC = lenA + lenB;
  const limA = startA + lenA;
  const limB = startB + lenB;
  const limC = startC + lenC;
  let a = startA;
  let b = startB;
  for (let c = startC; c < limC; c++) {
    if (a === limA) {
      if (b !== c) buf[c] = buf[b]!;
      b++;
    } else if (b === limB) {
      if (a !== c) buf[c] = buf[a]!;
      a++;
    } else if (comparator(buf[a]!, buf[b]!) < 0) {
      if (a !== c) buf[c] = buf[a]!;
      a++;
    } else {
      if (b !== c) buf[c] = buf[b]!;
      b++;
    }
  }
  if (a !== limA || b !== limB) throw new Error('inconsistent state');
}

/**
 * Merges the sorted items `bufA[startA, startA + lenA)` and the sorted items
 * `bufC[startC + lenA, startC + lenA + lenB)` into `bufC[startC, startC + lenA + lenB)`.
 * @internal
 */
export function mergeSortedArraysIntoGap<T>(
  bufA: ItemBuffer<T>,
  startA: number,
  lenA: number,
  bufC: ItemBuffer<T>,
  startC: number,
  lenB: number,
  comparator: Comparator<T>,
): void {
  const limA = startA + lenA;
  const limB = startC + lenA + lenB;
  let a = startA;
  let b = startC + lenA;
  let c = startC;
  while (a < limA) {
    if (b === limB || comparator(bufA[a]!, bufC[b]!) < 0) {
      bufC[c++] = bufA[a++]!;
    } else {
      bufC[c++] = bufC[b++]!;
    }
  }
}

/** Result of {@link generalCompress}. @internal */
export interface CompressResult {
  finalNumLevels: number;
  finalCapacity: number;
  finalNumItems: number;
}

/**
 * Compacts the levels described by `inLevels` (within `items`) until the sketch satisfies its space
 * constraints, writing the new level boundaries into `outLevels`. All levels except level zero must be
 * sorted before the call and remain sorted afterwards. `inLevels` and `outLevels` need room for the final
 * number of levels plus two entries.
 * @internal
 */
export function generalCompress<T>(
  k: number,
  m: number,
  numLevelsIn: number,
  items: ItemBuffer<T>,
  inLevels: Uint32Array,
  outLevels: Uint32Array,
  isLevelZeroSorted: boolean,
  comparator: Comparator<T>,
  random: RandomSource,
  sortRange: (items: ItemBuffer<T>, from: number, to: number) => void,
): CompressResult {
  if (numLevelsIn === 0) throw new Error('numLevelsIn == 0');
  const startingItemCount = inLevels[numLevelsIn]! - inLevels[0]!;
  let currentNumLevels = numLevelsIn;
  let currentItemCount = startingItemCount; // decreases with each compaction
  let targetItemCount = computeTotalCapacity(k, m, currentNumLevels); // increases if we add levels
  let doneYet = false;
  outLevels[0] = 0;
  let currentLevel = 0;
  while (!doneYet) {
    // If we are at the current top level, add an empty level above it for convenience,
    // but do not increment numLevels until later
    if (currentLevel === currentNumLevels - 1) {
      inLevels[currentLevel + 2] = inLevels[currentLevel + 1]!;
    }

    const rawBeg = inLevels[currentLevel]!;
    const rawLim = inLevels[currentLevel + 1]!;
    const rawPop = rawLim - rawBeg;

    if (currentItemCount < targetItemCount || rawPop < levelCapacity(k, currentNumLevels, currentLevel, m)) {
      // move level over as is; make sure we are not moving data upwards
      if (rawBeg < outLevels[currentLevel]!) throw new Error('wrong move');
      if (rawBeg !== outLevels[currentLevel]!) items.copyWithin(outLevels[currentLevel]!, rawBeg, rawLim);
      outLevels[currentLevel + 1] = outLevels[currentLevel]! + rawPop;
    } else {
      // The sketch is too full AND this level is too full, so we compact it.
      // Note: this can add a level and thus change the sketch's capacities
      const popAbove = inLevels[currentLevel + 2]! - rawLim;
      const oddPop = isOdd(rawPop);
      const adjBeg = oddPop ? 1 + rawBeg : rawBeg;
      const adjPop = oddPop ? rawPop - 1 : rawPop;
      const halfAdjPop = adjPop / 2;

      if (oddPop) {
        // move one guy over
        if (outLevels[currentLevel]! !== rawBeg) items[outLevels[currentLevel]!] = items[rawBeg]!;
        outLevels[currentLevel + 1] = outLevels[currentLevel]! + 1;
      } else {
        outLevels[currentLevel + 1] = outLevels[currentLevel]!;
      }

      // level zero might not be sorted, so we must sort it if we wish to compact it
      if (currentLevel === 0 && !isLevelZeroSorted) sortRange(items, adjBeg, adjBeg + adjPop);

      if (popAbove === 0) {
        // Level above is empty, so halve up
        randomlyHalveUp(items, adjBeg, adjPop, random);
      } else {
        // Level above is nonempty, so halve down, then merge up
        randomlyHalveDown(items, adjBeg, adjPop, random);
        mergeSortedArrays(items, adjBeg, halfAdjPop, rawLim, popAbove, adjBeg + halfAdjPop, comparator);
      }

      // track the fact that we just eliminated some data
      currentItemCount -= halfAdjPop;

      // adjust the boundaries of the level above
      inLevels[currentLevel + 1] = inLevels[currentLevel + 1]! - halfAdjPop;

      // increment numLevels if we just compacted the old top level;
      // this creates some more capacity (the size of the new bottom level)
      if (currentLevel === currentNumLevels - 1) {
        currentNumLevels++;
        targetItemCount += levelCapacity(k, currentNumLevels, 0, m);
      }
    }

    // determine whether we have processed all levels yet (including any new levels that we created)
    if (currentLevel === currentNumLevels - 1) doneYet = true;
    currentLevel++;
  }

  if (outLevels[currentNumLevels]! - outLevels[0]! !== currentItemCount)
    throw new Error('inconsistent state');

  return {
    finalNumLevels: currentNumLevels,
    finalCapacity: targetItemCount,
    finalNumItems: currentItemCount,
  };
}
