/*
 * VarOpt weighted sampling sketch.
 * Ported from C++ sampling/include/var_opt_sketch{,_impl}.hpp (Kevin Lang, Jon Malkin), with
 * reference to Java org.apache.datasketches.sampling.VarOptItemsSketch.
 */

import { formatDouble } from '../common/format';
import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { defaultRandom, type RandomSource } from '../common/random';
import type { ResizeFactor } from '../common/resize-factor';
import type { SerDe } from '../common/serde';
import { checkedWeightSum } from '../common/weight';
import {
  ceilLog2,
  checkIntRange,
  checkResizeFactor,
  getAdjustedSize,
  nextDoubleExcludeZero,
  nextInt,
  pseudoHypergeometricLBonP,
  pseudoHypergeometricUBonP,
  requireSerde,
  startingSubMultiple,
  type SampleSubsetSummary,
} from './sampling-util';

/** Maximum value of the VarOpt parameter k (2^31 - 2). */
export const VAR_OPT_MAX_K = 2147483646;

const MIN_LG_ARR_ITEMS = 4;
const PREAMBLE_LONGS_EMPTY = 1;
const PREAMBLE_LONGS_WARMUP = 3;
const PREAMBLE_LONGS_FULL = 4;
const SER_VER = 2;
const FAMILY_ID = 13;
const EMPTY_FLAG_MASK = 4;
const GADGET_FLAG_MASK = 128;
/** Physical storage is allocated lazily; never pre-allocate more than this many slots. */
const MAX_INITIAL_PHYSICAL = 1024;

/** A sampled item with its (adjusted) weight. */
export interface WeightedSample<T> {
  /** The sampled item. */
  readonly item: T;
  /** The item's weight in the sample (its original weight, or tau for reservoir-region items). */
  readonly weight: number;
}

/** Options for {@link VarOptSketch}. */
export interface VarOptSketchOptions {
  /** Maximum number of samples, 1 <= k <= 2^31 - 2. */
  k: number;
  /** Growth factor of the internal arrays while filling up (default `ResizeFactor.X8`). */
  resizeFactor?: ResizeFactor;
  /** Source of randomness (default: Math.random). */
  random?: RandomSource;
}

/** Options for {@link VarOptSketch.deserialize}. */
export interface VarOptDeserializeOptions<T> {
  /** Item deserializer matching the one used to serialize. */
  serde: SerDe<T>;
  /** Source of randomness for subsequent updates (default: Math.random). */
  random?: RandomSource;
}

function initialAllocSize(k: number, rf: number): number {
  const ceilingLgK = ceilLog2(k);
  const initialLgSize = startingSubMultiple(ceilingLgK, rf, MIN_LG_ARR_ITEMS);
  let alloc = getAdjustedSize(k, 2 ** initialLgSize);
  if (alloc === k) ++alloc; // if full size, need to leave 1 for the gap
  return alloc;
}

/**
 * VarOpt sketch: a weighted sample of at most k items from a stream of (item, weight) pairs that
 * minimizes the variance of subset-sum estimates ("variance optimal" sampling, Cohen et al.).
 *
 * Items with large weights are kept exactly (the "heavy" H region) while the rest are sampled into a
 * reservoir (R region) where each represents the same weight tau. Subset sums are estimated with
 * {@link estimateSubsetSum}. Up to k items the sketch is exact.
 *
 * Binary compatible with C++ `var_opt_sketch<T>` and Java `VarOptItemsSketch<T>`.
 *
 * @typeParam T - item type; serialization requires a matching {@link SerDe}.
 */
export class VarOptSketch<T> {
  private k: number; // max size of sketch, in items
  private h = 0; // number of items in heap
  private m = 0; // number of items in middle region
  private r = 0; // number of items in reservoir-like region
  private n = 0; // total number of items processed by sketch
  private totalWtR = 0; // total weight of items in reservoir-like area
  private totalWeight = 0; // total weight of the input stream
  private readonly rf: ResizeFactor;
  private currItemsAlloc: number; // logical (reference) allocated array size
  private data: (T | undefined)[];
  private weights: Float64Array; // physical storage, may be shorter than currItemsAlloc
  // Union state (see C++ var_opt_sketch.hpp): count of marked items in H, and the marks array.
  private numMarksInH = 0;
  private marks: Uint8Array | null;
  // True if the H region might not satisfy the heap property (images produced by the union's
  // mark-moving coercer, or deserialized ones); it is re-heapified before the next sampling update.
  private heapDirty = false;
  private readonly random: RandomSource;

  /**
   * Creates an empty sketch.
   * @throws RangeError if `k` is not an integer in [1, 2^31 - 2] or the resize factor is invalid
   */
  constructor(options: VarOptSketchOptions) {
    checkIntRange('k', options.k, 1, VAR_OPT_MAX_K);
    this.k = options.k;
    this.rf = checkResizeFactor(options.resizeFactor);
    this.random = options.random ?? defaultRandom;
    this.currItemsAlloc = initialAllocSize(this.k, this.rf);
    const phys = Math.min(this.currItemsAlloc, MAX_INITIAL_PHYSICAL);
    this.data = new Array<T | undefined>(phys);
    this.weights = new Float64Array(phys);
    this.marks = null;
  }

  /** @internal Creates an empty gadget (sketch with marks) for {@link VarOptUnion}. */
  static newGadget<T>(k: number, random: RandomSource, resizeFactor?: ResizeFactor): VarOptSketch<T> {
    const sk = new VarOptSketch<T>({ k, random, resizeFactor });
    sk.marks = new Uint8Array(sk.weights.length);
    return sk;
  }

  // ------------------------------------------------------------------------------------------
  // Queries
  // ------------------------------------------------------------------------------------------

  /** Returns the configured maximum number of samples k. */
  getK(): number {
    return this.k;
  }

  /** Returns the number of items processed (the stream length). */
  getN(): number {
    return this.n;
  }

  /** Returns the number of samples currently in the sketch, at most k. */
  getNumSamples(): number {
    const numInSketch = this.h + this.r;
    return numInSketch < this.k ? numInSketch : this.k;
  }

  /** Returns true if the sketch has not seen any items. */
  isEmpty(): boolean {
    return this.h === 0 && this.r === 0;
  }

  /** Returns the resize factor of this sketch. */
  getResizeFactor(): ResizeFactor {
    return this.rf;
  }

  /**
   * Iterates over the samples as `{ item, weight }` pairs: first the heavy items with their exact
   * weights, then the reservoir items, each with weight tau = (total reservoir weight) / r.
   */
  *[Symbol.iterator](): IterableIterator<WeightedSample<T>> {
    const h = this.h;
    for (let i = 0; i < h; ++i) {
      yield { item: this.data[i] as T, weight: this.weights[i]! };
    }
    if (this.r > 0) {
      const tau = this.getTau();
      const end = h + this.r + 1;
      for (let i = h + 1; i < end; ++i) {
        yield { item: this.data[i] as T, weight: tau };
      }
    }
  }

  /**
   * Returns copies of the sampled items and their weights, in iteration order.
   * (Java `VarOptItemsSamples.items()` / `weights()`.)
   */
  getSamples(): { items: T[]; weights: Float64Array } {
    const num = this.h + this.r;
    const items = new Array<T>(num);
    const weights = new Float64Array(num);
    let j = 0;
    for (const s of this) {
      items[j] = s.item;
      weights[j++] = s.weight;
    }
    return { items, weights };
  }

  /**
   * Estimates the total weight of the items satisfying `predicate`, with approximate bounds at
   * 2 standard deviations. Exact (lower = estimate = upper) while the sketch is in exact mode.
   */
  estimateSubsetSum(predicate: (item: T) => boolean): SampleSubsetSummary {
    if (this.n === 0) {
      return { lowerBound: 0, estimate: 0, upperBound: 0, totalSketchWeight: 0 };
    }

    const addWeight = (a: number, b: number): number => {
      const sum = a + b;
      return Number.isFinite(sum) ? sum : this.totalWeight;
    };
    let totalWtH = 0.0;
    let hTrueWt = 0.0;
    let idx = 0;
    for (; idx < this.h; ++idx) {
      const wt = this.weights[idx]!;
      totalWtH = addWeight(totalWtH, wt);
      if (predicate(this.data[idx] as T)) hTrueWt = addWeight(hTrueWt, wt);
    }

    // if only heavy items, we have an exact answer
    if (this.r === 0) {
      return { lowerBound: hTrueWt, estimate: hTrueWt, upperBound: hTrueWt, totalSketchWeight: hTrueWt };
    }

    // since r > 0, we know we have samples
    const numSamples = this.n - this.h;
    const effectiveSamplingRate = this.r / numSamples;
    if (effectiveSamplingRate < 0.0 || effectiveSamplingRate > 1.0) {
      throw new Error('invalid sampling rate outside [0.0, 1.0]');
    }

    let rTrueCount = 0;
    ++idx; // skip the gap
    for (; idx < this.k + 1; ++idx) {
      if (predicate(this.data[idx] as T)) ++rTrueCount;
    }

    const lbTrueFraction = pseudoHypergeometricLBonP(this.r, rTrueCount, effectiveSamplingRate);
    const estimatedTrueFraction = (1.0 * rTrueCount) / this.r;
    const ubTrueFraction = pseudoHypergeometricUBonP(this.r, rTrueCount, effectiveSamplingRate);

    return {
      lowerBound: addWeight(hTrueWt, this.totalWtR * lbTrueFraction),
      estimate: addWeight(hTrueWt, this.totalWtR * estimatedTrueFraction),
      upperBound: addWeight(hTrueWt, this.totalWtR * ubTrueFraction),
      totalSketchWeight: addWeight(totalWtH, this.totalWtR),
    };
  }

  // ------------------------------------------------------------------------------------------
  // Updates
  // ------------------------------------------------------------------------------------------

  /**
   * Presents an item with the given weight to the sketch.
   * @param weight - strictly positive, finite weight (default 1)
   * @throws RangeError if the weight is not positive and finite
   */
  update(item: T, weight = 1.0): void {
    if (Number.isFinite(weight) && weight > 0 && this.totalWeight + weight > Number.MAX_VALUE / 2) {
      checkedWeightSum(this.totalWeight, weight);
      // Candidate sums can overflow in a different order than the stream total.
      const copy = this.copyAs(false, this.n);
      copy.updateInternal(item, weight, false);
      this.adoptState(copy);
      return;
    }
    this.updateInternal(item, weight, false);
  }

  private adoptState(source: VarOptSketch<T>): void {
    this.k = source.k;
    this.h = source.h;
    this.m = source.m;
    this.r = source.r;
    this.n = source.n;
    this.totalWtR = source.totalWtR;
    this.totalWeight = source.totalWeight;
    this.currItemsAlloc = source.currItemsAlloc;
    this.data = source.data;
    this.weights = source.weights;
    this.marks = source.marks;
    this.numMarksInH = source.numMarksInH;
    this.heapDirty = source.heapDirty;
  }

  /** Resets the sketch to its empty state, keeping k and the resize factor. */
  reset(): void {
    this.currItemsAlloc = initialAllocSize(this.k, this.rf);
    const phys = Math.min(this.currItemsAlloc, MAX_INITIAL_PHYSICAL);
    this.data = new Array<T | undefined>(phys);
    this.weights = new Float64Array(phys);
    if (this.marks !== null) this.marks = new Uint8Array(phys);
    this.n = 0;
    this.h = 0;
    this.m = 0;
    this.r = 0;
    this.numMarksInH = 0;
    this.totalWtR = 0.0;
    this.totalWeight = 0.0;
    this.heapDirty = false;
  }

  private updateInternal(item: T, weight: number, mark: boolean, countWeight = true): void {
    if (typeof weight !== 'number') throw new TypeError('weight must be a number');
    if (weight <= 0.0 || Number.isNaN(weight) || !Number.isFinite(weight)) {
      throw new RangeError(`Item weights must be positive and finite. Found: ${weight}`);
    }

    const totalWeight = countWeight ? checkedWeightSum(this.totalWeight, weight) : this.totalWeight;
    if (!Number.isSafeInteger(this.n + 1)) throw new RangeError('Item count exceeds the safe integer range');
    this.totalWeight = totalWeight;
    ++this.n;

    if (this.r === 0) {
      // exact mode
      this.updateWarmupPhase(item, weight, mark);
    } else {
      if (this.heapDirty) {
        this.convertToHeap();
        this.heapDirty = false;
      }
      // C++ throws here unless peek_min() >= tau, which fails through rounding when H holds items
      // of weight equal to tau, and for the union results of C++/Java whose H region has items
      // lighter than tau (see VarOptUnion.getResult). Like Java (where this is only an assert),
      // the update proceeds: growCandidateSet() pulls such light H items into the candidate set,
      // so the sketch is consistent again after this update.

      // what tau would be if deletion candidates turn out to be R plus the new item
      // note: (r + 1) - 1 is intentional
      const hypotheticalTau = checkedWeightSum(weight, this.totalWtR) / this.r;

      // is new item's turn to be considered for reservoir?
      const condition1 = this.h === 0 || weight <= this.peekMin();

      // is new item light enough for reservoir?
      const condition2 = weight < hypotheticalTau;

      if (condition1 && condition2) {
        this.updateLight(item, weight, mark);
      } else if (this.r === 1) {
        this.updateHeavyREq1(item, weight, mark);
      } else {
        this.updateHeavyGeneral(item, weight, mark);
      }
    }
  }

  private updateWarmupPhase(item: T, weight: number, mark: boolean): void {
    if (this.r > 0 || this.m !== 0 || this.h > this.k) {
      throw new Error('invalid sketch state during warmup');
    }

    if (this.h >= this.currItemsAlloc) this.growDataArrays();
    if (this.h >= this.weights.length) this.growPhysical(this.h + 1);

    // store items as they come in until full
    this.data[this.h] = item;
    this.weights[this.h] = weight;
    if (this.marks !== null) this.marks[this.h] = mark ? 1 : 0;
    ++this.h;
    this.numMarksInH += mark ? 1 : 0;

    // check if need to heapify
    if (this.h > this.k) this.transitionFromWarmup();
  }

  /* In the "light" case the new item has weight <= old_tau, so would appear to the right of the
     R items in a hypothetical reverse-sorted list. It is easy to prove that it is light enough to
     be part of this round's downsampling */
  private updateLight(item: T, weight: number, mark: boolean): void {
    if (this.r === 0 || this.r + this.h !== this.k) {
      throw new Error('invalid sketch state during light warmup');
    }
    const mSlot = this.h; // index of the gap, which becomes the M region
    this.data[mSlot] = item;
    this.weights[mSlot] = weight;
    if (this.marks !== null) this.marks[mSlot] = mark ? 1 : 0;
    ++this.m;

    this.growCandidateSet(checkedWeightSum(this.totalWtR, weight), this.r + 1);
  }

  /* In the "heavy" case the new item has weight > old_tau, so would appear to the left of items
     in R in a hypothetical reverse-sorted list and might or might not be light enough be part of
     this round's downsampling. [After first splitting off the R=1 case] we greatly simplify the
     code by putting the new item into the H heap whether it needs to be there or not. */
  private updateHeavyGeneral(item: T, weight: number, mark: boolean): void {
    if (this.r < 2 || this.m !== 0 || this.r + this.h !== this.k) {
      throw new Error('invalid sketch state during heavy general update');
    }
    // put into H, although may come back out momentarily
    this.push(item, weight, mark);
    this.growCandidateSet(this.totalWtR, this.r);
  }

  /* Since R < 2, we must grab an M item to have a valid starting point for growCandidateSet() */
  private updateHeavyREq1(item: T, weight: number, mark: boolean): void {
    if (this.r !== 1 || this.m !== 0 || this.r + this.h !== this.k) {
      throw new Error('invalid sketch state during heavy r=1 update');
    }
    this.push(item, weight, mark); // new item into H
    this.popMinToMRegion(); // pop lightest back into M

    // Any set of two items is downsample-able to one item,
    // so the two lightest items are a valid starting point for the following
    const mSlot = this.k - 1; // array is k+1, 1 in R, so slot before is M
    this.growCandidateSet(checkedWeightSum(this.weights[mSlot]!, this.totalWtR), 2);
  }

  /**
   * @internal Decreases k by 1, updating stored values as needed. Used by the union to force
   * marked items out of H and into the reservoir region.
   */
  decreaseKBy1(): void {
    if (this.k <= 1) throw new Error('Cannot decrease k below 1 in union');

    if (this.h === 0 && this.r === 0) {
      // exact mode, but no data yet; this reduction is somewhat gratuitous
      --this.k;
    } else if (this.h > 0 && this.r === 0) {
      // exact mode, but we have some data
      --this.k;
      if (this.h > this.k) this.transitionFromWarmup();
    } else if (this.h > 0 && this.r > 0) {
      // reservoir mode, but we have some exact samples. Pull an item out of H, reduce k, and
      // then re-insert the item.

      // first, slide the R zone to the left by 1, temporarily filling the gap
      const oldGapIdx = this.h;
      const oldFinalRIdx = this.h + 1 + this.r - 1;
      if (oldFinalRIdx !== this.k) throw new Error('gadget in invalid state');
      this.swapValues(oldFinalRIdx, oldGapIdx);

      // now we pull an item out of H; any item is ok, but if we grab the rightmost and then
      // reduce h, the heap invariant will be preserved (and the gap will be restored), plus
      // the push() of the item that will probably happen later will be cheap.
      const pulledIdx = this.h - 1;
      const pulledItem = this.data[pulledIdx] as T;
      const pulledWeight = this.weights[pulledIdx]!;
      const pulledMark = this.marks !== null && this.marks[pulledIdx] === 1;

      if (pulledMark) --this.numMarksInH;
      this.weights[pulledIdx] = -1.0; // to make bugs easier to spot

      --this.h;
      --this.k;
      --this.n; // will be re-incremented with the update

      this.updateInternal(pulledItem, pulledWeight, pulledMark, false);
    } else if (this.h === 0 && this.r > 0) {
      // pure reservoir mode, so can simply eject a randomly chosen sample from the reservoir
      if (this.r < 2) throw new Error('r too small for pure reservoir mode');

      const rIdxToDelete = 1 + nextInt(this.random, this.r); // 1 for the gap
      const rightmostRIdx = 1 + this.r - 1;
      this.swapValues(rIdxToDelete, rightmostRIdx);
      this.weights[rightmostRIdx] = -1.0;
      this.data[rightmostRIdx] = undefined;

      --this.k;
      --this.r;
    }
  }

  private growDataArrays(): void {
    const prevSize = this.currItemsAlloc;
    this.currItemsAlloc = getAdjustedSize(this.k, this.currItemsAlloc * 2 ** this.rf);
    if (this.currItemsAlloc === this.k) ++this.currItemsAlloc;
    if (prevSize < this.currItemsAlloc) {
      this.growPhysical(Math.min(this.currItemsAlloc, Math.max(this.weights.length * 2, prevSize + 1)));
    }
  }

  private growPhysical(minSize: number): void {
    if (minSize <= this.weights.length) return;
    const size = Math.max(minSize, Math.min(this.weights.length * 2, this.k + 1));
    const w = new Float64Array(size);
    w.set(this.weights);
    this.weights = w;
    if (this.marks !== null) {
      const mk = new Uint8Array(size);
      mk.set(this.marks);
      this.marks = mk;
    }
  }

  private transitionFromWarmup(): void {
    // Move the 2 lightest items from H to M
    // But the lighter really belongs in R, so update counts to reflect that
    this.convertToHeap();
    this.popMinToMRegion();
    this.popMinToMRegion();
    --this.m;
    ++this.r;

    if (this.h !== this.k - 1 || this.m !== 1 || this.r !== 1) {
      throw new Error('invalid state for transitioning from warmup');
    }

    // Update total weight in R and then, having grabbed the value, overwrite
    // in weight array to help make bugs more obvious
    this.totalWtR = this.weights[this.k]!; // only one item, known location
    this.weights[this.k] = -1.0;

    // The two lightest items are necessarily downsample-able to one item,
    // and are therefore a valid initial candidate set
    this.growCandidateSet(checkedWeightSum(this.weights[this.k - 1]!, this.totalWtR), 2);
  }

  private convertToHeap(): void {
    if (this.h < 2) return; // nothing to do
    const lastSlot = this.h - 1;
    const lastNonLeaf = Math.floor((lastSlot + 1) / 2) - 1;
    for (let j = lastNonLeaf; j >= 0; --j) this.restoreTowardsLeaves(j);
  }

  private restoreTowardsLeaves(slotIn: number): void {
    const lastSlot = this.h - 1;
    if (this.h === 0 || slotIn > lastSlot) throw new Error('invalid heap state');
    const w = this.weights;
    let slot = slotIn;
    let child = 2 * slotIn + 1; // might be invalid, need to check

    while (child <= lastSlot) {
      const child2 = child + 1; // might also be invalid
      if (child2 <= lastSlot && w[child2]! < w[child]!) {
        // switch to other child if it's both valid and smaller
        child = child2;
      }
      if (w[slot]! <= w[child]!) break; // invariant holds so we're done
      this.swapValues(slot, child);
      slot = child;
      child = 2 * slot + 1;
    }
  }

  private restoreTowardsRoot(slotIn: number): void {
    const w = this.weights;
    let slot = slotIn;
    let p = Math.floor((slot + 1) / 2) - 1; // valid if slot >= 1
    while (slot > 0 && w[slot]! < w[p]!) {
      this.swapValues(slot, p);
      slot = p;
      p = Math.floor((slot + 1) / 2) - 1;
    }
  }

  private push(item: T, wt: number, mark: boolean): void {
    this.data[this.h] = item;
    this.weights[this.h] = wt;
    if (this.marks !== null) {
      this.marks[this.h] = mark ? 1 : 0;
      this.numMarksInH += mark ? 1 : 0;
    }
    ++this.h;
    this.restoreTowardsRoot(this.h - 1);
  }

  private popMinToMRegion(): void {
    if (this.h === 0 || this.h + this.m + this.r !== this.k + 1) {
      throw new Error('invalid heap state popping min to M region');
    }
    if (this.h === 1) {
      // just update bookkeeping
      ++this.m;
      --this.h;
    } else {
      // main case
      const tgt = this.h - 1; // last slot, will swap with root
      this.swapValues(0, tgt);
      ++this.m;
      --this.h;
      this.restoreTowardsLeaves(0);
    }
    if (this.isMarked(this.h)) --this.numMarksInH;
  }

  private swapValues(src: number, dst: number): void {
    const d = this.data;
    const tmp = d[src];
    d[src] = d[dst];
    d[dst] = tmp;
    const w = this.weights;
    const tw = w[src]!;
    w[src] = w[dst]!;
    w[dst] = tw;
    const mk = this.marks;
    if (mk !== null) {
      const tm = mk[src]!;
      mk[src] = mk[dst]!;
      mk[dst] = tm;
    }
  }

  /* When entering here we should be in a well-characterized state where the new item has been
     placed in either h or m and we have a valid but not necessarily maximal sampling plan figured
     out. The array is completely full at this point. Everyone in h and m has an explicit weight.
     The candidates are right-justified and are either just the r set or the r set + exactly one m
     item. The number of cands is at least 2. We will now grow the candidate set as much as
     possible by pulling sufficiently light items from h to m. */
  private growCandidateSet(wtCands: number, numCands: number): void {
    if (
      this.h + this.m + this.r !== this.k + 1 ||
      numCands < 1 ||
      numCands !== this.m + this.r ||
      this.m >= 2
    ) {
      throw new Error('invariant violated when growing candidate set');
    }

    while (this.h > 0) {
      const nextWt = this.peekMin();
      const nextTotWt = checkedWeightSum(wtCands, nextWt);

      // test for strict lightness of next prospect (denominator multiplied through)
      // ideally: (next_wt * (next_num_cands-1) < next_tot_wt) but can use num_cands directly
      if (nextWt * numCands < nextTotWt) {
        wtCands = nextTotWt;
        ++numCands;
        this.popMinToMRegion(); // adjusts h and m
      } else {
        break;
      }
    }

    this.downsampleCandidateSet(wtCands, numCands);
  }

  private downsampleCandidateSet(wtCands: number, numCands: number): void {
    if (numCands < 2 || this.h + numCands !== this.k + 1) {
      throw new Error('invalid num_cands when downsampling');
    }

    // need this before overwriting anything
    const deleteSlot = this.chooseDeleteSlot(wtCands, numCands);
    const leftmostCandSlot = this.h;
    if (deleteSlot < leftmostCandSlot || deleteSlot > this.k) {
      throw new Error('invalid delete slot index when downsampling');
    }

    // Overwrite weights for items from M moving into R, to make bugs more obvious. Also needed
    // so anyone reading the weight knows if it's invalid without checking h and m
    const stopIdx = leftmostCandSlot + this.m;
    for (let j = leftmostCandSlot; j < stopIdx; ++j) this.weights[j] = -1.0;

    // The next line works even when deleteSlot == leftmostCandSlot
    this.data[deleteSlot] = this.data[leftmostCandSlot];
    this.data[leftmostCandSlot] = undefined; // the gap

    this.m = 0;
    this.r = numCands - 1;
    this.totalWtR = wtCands;
  }

  private chooseDeleteSlot(wtCands: number, numCands: number): number {
    if (this.r === 0) throw new Error('choosing delete slot while in exact mode');

    if (this.m === 0) {
      // this happens if we insert a really heavy item
      return this.pickRandomSlotInR();
    } else if (this.m === 1) {
      // check if we keep the item in M or pick one from R
      // p(keep) = (num_cand - 1) * wt_M / wt_cand
      const wtMCand = this.weights[this.h]!; // slot of item in M is h
      const draw = nextDoubleExcludeZero(this.random);
      const keep =
        wtCands > Number.MAX_VALUE / numCands
          ? draw < (numCands - 1) * (wtMCand / wtCands)
          : wtCands * draw < (numCands - 1) * wtMCand;
      if (keep) {
        return this.pickRandomSlotInR(); // keep item in M
      }
      return this.h; // index of item in M
    } else {
      // general case
      const deleteSlot = this.chooseWeightedDeleteSlot(wtCands, numCands);
      const firstRSlot = this.h + this.m;
      return deleteSlot === firstRSlot ? this.pickRandomSlotInR() : deleteSlot;
    }
  }

  private chooseWeightedDeleteSlot(wtCands: number, numCands: number): number {
    if (this.m < 1) throw new Error('must have weighted delete slot');

    const offset = this.h;
    const finalM = offset + this.m - 1;
    const numToKeep = numCands - 1;

    const scale = wtCands > Number.MAX_VALUE / (numCands * (this.m + 1)) ? wtCands : 1;
    let leftSubtotal = 0.0;
    let rightSubtotal = -(wtCands / scale) * nextDoubleExcludeZero(this.random);

    for (let i = offset; i <= finalM; ++i) {
      leftSubtotal += numToKeep * (this.weights[i]! / scale);
      rightSubtotal += wtCands / scale;
      if (leftSubtotal < rightSubtotal) return i;
    }

    // this slot tells caller that we need to delete out of R
    return finalM + 1;
  }

  private pickRandomSlotInR(): number {
    if (this.r === 0) throw new Error('r = 0 when picking slot in R region');
    const offset = this.h + this.m;
    return this.r === 1 ? offset : offset + nextInt(this.random, this.r);
  }

  private peekMin(): number {
    if (this.h === 0) throw new Error('h = 0 when checking min in H region');
    return this.weights[0]!;
  }

  private isMarked(idx: number): boolean {
    return this.marks === null ? false : this.marks[idx] === 1;
  }

  /** @internal tau = (total R weight) / r, or NaN in exact mode. */
  getTau(): number {
    return this.r === 0 ? NaN : this.totalWtR / this.r;
  }

  /** @internal Removes the marks of a gadget, turning it into a plain sketch. */
  stripMarks(): void {
    if (this.marks === null) throw new Error('request to strip marks from non-gadget');
    this.numMarksInH = 0;
    this.marks = null;
  }

  /**
   * @internal Copy of this sketch with n replaced by `adjustedN`; marks are dropped when
   * `asSketch` is true (C++ copy constructor `var_opt_sketch(other, as_sketch, adjusted_n)`).
   */
  copyAs(asSketch: boolean, adjustedN: number, random: RandomSource = this.random): VarOptSketch<T> {
    const sk = new VarOptSketch<T>({ k: this.k, resizeFactor: this.rf, random });
    sk.h = this.h;
    sk.m = this.m;
    sk.r = this.r;
    sk.n = adjustedN;
    sk.totalWtR = this.totalWtR;
    sk.totalWeight = this.totalWeight;
    sk.currItemsAlloc = this.currItemsAlloc;
    sk.data = this.data.slice();
    sk.weights = this.weights.slice();
    sk.heapDirty = this.heapDirty;
    if (!asSketch && this.marks !== null) {
      sk.marks = this.marks.slice();
      sk.numMarksInH = this.numMarksInH;
    } else {
      sk.marks = null;
      sk.numMarksInH = 0;
    }
    return sk;
  }

  /** @internal Visits the H region items in storage order. */
  forEachH(fn: (item: T, weight: number, marked: boolean) => void): void {
    for (let i = 0; i < this.h; ++i) {
      fn(this.data[i] as T, this.weights[i]!, this.marks !== null && this.marks[i] === 1);
    }
  }

  /**
   * @internal Visits the R region items with per-item weight tau, correcting the last item so
   * the weights add up to the exact total R weight (C++ non-const iterator).
   */
  forEachRCorrected(fn: (item: T, weight: number) => void): void {
    if (this.r === 0) return;
    const tau = this.getTau();
    const finalIdx = this.h + 1 + this.r;
    let cum = 0.0;
    for (let idx = this.h + 1; idx < finalIdx; ++idx) {
      const wt = idx === finalIdx - 1 ? this.totalWtR - cum : tau;
      fn(this.data[idx] as T, wt);
      cum += tau;
    }
  }

  /** @internal Updates as a union gadget would (with a mark). */
  updateMarked(item: T, weight: number, mark: boolean): void {
    this.updateInternal(item, weight, mark);
  }

  // ------------------------------------------------------------------------------------------
  // Serialization
  // ------------------------------------------------------------------------------------------

  /** Returns the number of bytes {@link serialize} would produce with the given SerDe. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    if (this.isEmpty()) return PREAMBLE_LONGS_EMPTY << 3;
    let numBytes = (this.r === 0 ? PREAMBLE_LONGS_WARMUP : PREAMBLE_LONGS_FULL) << 3;
    numBytes += this.h * 8; // weights
    if (this.marks !== null) numBytes += Math.ceil(this.h / 8);
    for (let i = 0; i < this.h; ++i) numBytes += serde.sizeOfItem(this.data[i] as T);
    const end = this.h + this.r + 1;
    for (let i = this.h + 1; i < end; ++i) numBytes += serde.sizeOfItem(this.data[i] as T);
    return numBytes;
  }

  /** Serializes the sketch in the binary format shared with C++ and Java. */
  serialize(serde: SerDe<T>): Uint8Array {
    const w = new ByteWriter(64 + (this.h + this.r) * 16);
    this.writeTo(w, serde);
    return w.toBytes();
  }

  /** @internal Writes the serialized image to `w`. */
  writeTo(w: ByteWriter, serde: SerDe<T>): void {
    const empty = this.isEmpty();
    const preLongs = empty
      ? PREAMBLE_LONGS_EMPTY
      : this.r === 0
        ? PREAMBLE_LONGS_WARMUP
        : PREAMBLE_LONGS_FULL;
    const firstByte = (preLongs & 0x3f) | (this.rf << 6);
    let flags = this.marks !== null ? GADGET_FLAG_MASK : 0;
    if (empty) flags |= EMPTY_FLAG_MASK;

    w.u8(firstByte).u8(SER_VER).u8(FAMILY_ID).u8(flags).u32(this.k);
    if (empty) return;

    w.u64n(this.n).u32(this.h).u32(this.r);
    if (this.r > 0) w.f64(this.totalWtR);
    for (let i = 0; i < this.h; ++i) w.f64(this.weights[i]!);

    if (this.marks !== null) {
      let val = 0;
      for (let i = 0; i < this.h; ++i) {
        if (this.marks[i] === 1) val |= 1 << (i & 0x7);
        if ((i & 0x7) === 0x7) {
          w.u8(val);
          val = 0;
        }
      }
      if ((this.h & 0x7) > 0) w.u8(val);
    }

    // the sample items, skipping the gap. Either h or r may be 0
    const items = new Array<T>(this.h + this.r);
    for (let i = 0; i < this.h; ++i) items[i] = this.data[i] as T;
    for (let i = 0; i < this.r; ++i) items[this.h + i] = this.data[this.h + 1 + i] as T;
    serde.serialize(w, items);
  }

  /**
   * Deserializes a sketch produced by this library, C++ or Java.
   * @param options - the item SerDe (and the random source for later operations)
   * @throws SketchFormatError if the bytes are malformed or truncated
   * @throws TypeError if the options or their serde are missing
   */
  static deserialize<T>(bytes: Uint8Array, options: VarOptDeserializeOptions<T>): VarOptSketch<T> {
    const serde = requireSerde(options);
    return VarOptSketch.readFrom(new ByteReader(bytes), serde, options.random ?? defaultRandom);
  }

  /** @internal Reads a serialized image starting at the reader's position. */
  static readFrom<T>(rd: ByteReader, serde: SerDe<T>, random: RandomSource): VarOptSketch<T> {
    rd.need(8, 'VarOpt preamble');
    const start = rd.position;
    const firstByte = rd.u8();
    const preambleLongs = firstByte & 0x3f;
    const rf = ((firstByte >> 6) & 0x03) as ResizeFactor;
    const serialVersion = rd.u8();
    const familyId = rd.u8();
    const flags = rd.u8();
    const k = rd.u32();

    checkPreambleLongs(preambleLongs, flags);
    checkFamilyAndSerializationVersion(familyId, serialVersion);
    if (rd.remaining + (rd.position - start) < preambleLongs << 3) {
      throw new SketchFormatError(`insufficient bytes for ${preambleLongs} preamble longs`);
    }
    if (k === 0 || k > VAR_OPT_MAX_K) {
      throw new SketchFormatError(`k must be at least 1 and less than 2^31 - 1. Found: ${k}`);
    }

    const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
    const isGadget = (flags & GADGET_FLAG_MASK) !== 0;

    if (isEmpty) {
      return isGadget
        ? VarOptSketch.newGadget<T>(k, random, rf)
        : new VarOptSketch<T>({ k, resizeFactor: rf, random });
    }

    const n = rd.u64n('n');
    const h = rd.u32();
    const r = rd.u32();
    const arraySize = validateAndGetTargetSize(preambleLongs, k, n, h, r, rf);

    let totalWtR = 0.0;
    let totalWeight = 0.0;
    if (preambleLongs === PREAMBLE_LONGS_FULL) {
      totalWtR = rd.f64();
      if (Number.isNaN(totalWtR) || r === 0 || totalWtR <= 0.0 || !Number.isFinite(totalWtR)) {
        throw new SketchFormatError(
          'Possible corruption: deserializing in full mode but r = 0 or invalid R weight. ' +
            `Found r = ${r}, R region weight = ${totalWtR}`,
        );
      }
      totalWeight = totalWtR;
    }

    // read the first h weights
    rd.need(h * 8, 'VarOpt weights');
    const hWeights = new Float64Array(h);
    for (let i = 0; i < h; ++i) {
      const wt = rd.f64();
      // updates only accept positive finite weights, so no writer produces anything else
      if (!(wt > 0.0) || !Number.isFinite(wt)) {
        throw new SketchFormatError(
          `Possible corruption: weights must be positive and finite when deserializing: ${wt}`,
        );
      }
      hWeights[i] = wt;
      const sum = totalWeight + wt;
      if (Number.isFinite(sum)) {
        totalWeight = sum;
      } else {
        // Reconstructing the total in wire order can round above the finite limit.
        const scaled = totalWeight / Number.MAX_VALUE + wt / Number.MAX_VALUE;
        if (scaled > 1 + 1e-12) throw new SketchFormatError('Possible corruption: total weight overflow');
        totalWeight = Number.MAX_VALUE;
      }
    }

    // read the first h marks as packed bytes iff we have a gadget
    let numMarksInH = 0;
    let hMarks: Uint8Array | null = null;
    if (isGadget) {
      hMarks = new Uint8Array(h);
      rd.need(Math.ceil(h / 8), 'VarOpt marks');
      let val = 0;
      for (let i = 0; i < h; ++i) {
        if ((i & 0x7) === 0) val = rd.u8();
        const mk = (val >> (i & 0x7)) & 0x1;
        hMarks[i] = mk;
        numMarksInH += mk;
      }
    }

    // read the sample items, skipping the gap. Either h or r may be 0
    const items = serde.deserialize(rd, h + r);
    if (items.length !== h + r) throw new SketchFormatError('SerDe returned an unexpected number of items');

    const sk = new VarOptSketch<T>({ k, resizeFactor: rf, random });
    const phys = r > 0 ? k + 1 : Math.max(h + 1, Math.min(arraySize, MAX_INITIAL_PHYSICAL));
    const weights = new Float64Array(phys);
    weights.fill(-1.0);
    weights.set(hWeights);
    const data = new Array<T | undefined>(phys);
    for (let i = 0; i < h; ++i) data[i] = items[i];
    for (let i = 0; i < r; ++i) data[h + 1 + i] = items[h + i];
    sk.data = data;
    sk.weights = weights;
    if (hMarks !== null) {
      const marks = new Uint8Array(phys);
      marks.set(hMarks);
      sk.marks = marks;
      sk.numMarksInH = numMarksInH;
    }
    sk.h = h;
    sk.m = 0;
    sk.r = r;
    sk.n = n;
    sk.totalWtR = totalWtR;
    sk.totalWeight = totalWeight;
    sk.currItemsAlloc = arraySize;
    sk.heapDirty = r > 0 && h > 1;
    return sk;
  }

  /**
   * @internal Replaces the contents with the result of the union's mark-moving coercer: H items
   * (unmarked) in the given order, then the R items; marks are dropped.
   */
  setFromUnionResult(
    k: number,
    n: number,
    hItems: T[],
    hWeights: number[],
    rItems: T[],
    totalWtR: number,
  ): void {
    const h = hItems.length;
    const r = rItems.length;
    const size = k + 1;
    const data = new Array<T | undefined>(size);
    const weights = new Float64Array(size);
    weights.fill(-1.0);
    for (let i = 0; i < h; ++i) {
      data[i] = hItems[i];
      weights[i] = hWeights[i]!;
    }
    // R region is filled from the back, so rItems[0] is at index k
    for (let i = 0; i < r; ++i) data[k - i] = rItems[i];
    this.data = data;
    this.weights = weights;
    this.marks = null;
    this.numMarksInH = 0;
    this.currItemsAlloc = size;
    this.k = k;
    this.n = n;
    this.h = h;
    this.m = 0;
    this.r = r;
    this.totalWtR = totalWtR;
    this.heapDirty = h > 1;
  }

  /** @internal Forces k (used to resolve a union gadget into a sketch). */
  forceSetK(k: number): void {
    this.k = k;
  }

  // ------------------------------------------------------------------------------------------
  // Strings
  // ------------------------------------------------------------------------------------------

  /** Returns a human-readable summary of the sketch (like C++ `to_string()`). */
  toString(): string {
    return (
      '### VarOpt SUMMARY:\n' +
      `   k            : ${this.k}\n` +
      `   h            : ${this.h}\n` +
      `   r            : ${this.r}\n` +
      `   weight_r     : ${formatDouble(this.totalWtR)}\n` +
      `   Current size : ${this.currItemsAlloc}\n` +
      `   Resize factor: ${2 ** this.rf}\n` +
      '### END SKETCH SUMMARY\n'
    );
  }

  /** Returns a listing of the samples and their weights (like C++ `items_to_string()`). */
  itemsToString(): string {
    let s = '### Sketch Items\n';
    let idx = 0;
    for (const { item, weight } of this) {
      s += `${idx}: ${String(item)}\twt = ${formatDouble(weight)}\n`;
      ++idx;
    }
    return s;
  }
}

function checkPreambleLongs(preambleLongs: number, flags: number): void {
  const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
  if (isEmpty) {
    if (preambleLongs !== PREAMBLE_LONGS_EMPTY) {
      throw new SketchFormatError(
        `Possible corruption: Preamble longs must be ${PREAMBLE_LONGS_EMPTY} for an empty sketch. Found: ${preambleLongs}`,
      );
    }
  } else if (preambleLongs !== PREAMBLE_LONGS_WARMUP && preambleLongs !== PREAMBLE_LONGS_FULL) {
    throw new SketchFormatError(
      `Possible corruption: Preamble longs must be ${PREAMBLE_LONGS_WARMUP} or ${PREAMBLE_LONGS_FULL} ` +
        `for a non-empty sketch. Found: ${preambleLongs}`,
    );
  }
}

function checkFamilyAndSerializationVersion(familyId: number, serVer: number): void {
  if (familyId === FAMILY_ID) {
    if (serVer !== SER_VER) {
      throw new SketchFormatError(
        `Possible corruption: VarOpt serialization version must be ${SER_VER}. Found: ${serVer}`,
      );
    }
    return;
  }
  throw new SketchFormatError(
    `Possible corruption: VarOpt family id must be ${FAMILY_ID}. Found: ${familyId}`,
  );
}

function validateAndGetTargetSize(
  preambleLongs: number,
  k: number,
  n: number,
  h: number,
  r: number,
  rf: number,
): number {
  let arraySize: number;
  if (n <= k) {
    if (preambleLongs !== PREAMBLE_LONGS_WARMUP) {
      throw new SketchFormatError(
        `Possible corruption: deserializing with n <= k but not in warmup mode. Found n = ${n}, k = ${k}`,
      );
    }
    if (n !== h) {
      throw new SketchFormatError(
        `Possible corruption: deserializing in warmup mode but n != h. Found n = ${n}, h = ${h}`,
      );
    }
    if (r > 0) {
      throw new SketchFormatError(
        `Possible corruption: deserializing in warmup mode but r > 0. Found r = ${r}`,
      );
    }
    if (h === 0) {
      // C++ to_log_2(ceiling_power_of_2(0)) rejects this image
      throw new SketchFormatError('Possible corruption: non-empty sketch with no items');
    }
    const ceilingLgK = ceilLog2(k);
    const minLgSize = ceilLog2(h);
    const initialLgSize = startingSubMultiple(ceilingLgK, rf, minLgSize);
    arraySize = getAdjustedSize(k, 2 ** initialLgSize);
    if (arraySize === k) ++arraySize; // if full size, need to leave 1 for the gap
  } else {
    if (preambleLongs !== PREAMBLE_LONGS_FULL) {
      throw new SketchFormatError(
        `Possible corruption: deserializing with n > k but not in full mode. Found n = ${n}, k = ${k}`,
      );
    }
    if (h + r !== k) {
      throw new SketchFormatError(
        `Possible corruption: deserializing in full mode but h + r != k. Found h = ${h}, r = ${r}, k = ${k}`,
      );
    }
    arraySize = k + 1;
  }
  return arraySize;
}
