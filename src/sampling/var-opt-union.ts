/*
 * Union of VarOpt sketches.
 * Ported from C++ sampling/include/var_opt_union{,_impl}.hpp, with the reservoir-sketch input of
 * Java org.apache.datasketches.sampling.VarOptItemsUnion.
 */

import { ByteReader, ByteWriter, SketchFormatError } from '../common/byte-io';
import { defaultRandom, type RandomSource } from '../common/random';
import type { SerDe } from '../common/serde';
import { checkedWeightSum } from '../common/weight';
import { ReservoirItemsSketch } from './reservoir-items-sketch';
import { checkIntRange, requireSerde } from './sampling-util';
import { VAR_OPT_MAX_K, VarOptSketch, type VarOptDeserializeOptions } from './var-opt-sketch';

const PREAMBLE_LONGS_EMPTY = 1;
const PREAMBLE_LONGS_NON_EMPTY = 4;
const SER_VER = 2;
const FAMILY_ID = 14;
const EMPTY_FLAG_MASK = 4;

/**
 * Consistency of a deserialized union with its gadget. Every condition holds for the unions
 * written by C++ and Java; images violating one would make getResult() throw or produce a sketch
 * that cannot be serialized.
 */
function checkUnionState(
  maxK: number,
  n: number,
  outerTauNumer: number,
  outerTauDenom: number,
  gadget: VarOptSketch<unknown>,
): void {
  const fail = (what: string): never => {
    throw new SketchFormatError(`Possible corruption: VarOpt union ${what}`);
  };
  if (gadget['marks'] === null) fail('gadget is not marked as a gadget');
  if (gadget.getK() !== maxK) fail(`gadget k ${gadget.getK()} differs from max k ${maxK}`);
  const gadgetN = gadget.getN();
  const marks: number = gadget['numMarksInH'];
  // the gadget sees the samples of the inputs, at most their n; sampled (marked) inputs had more
  if (n === 0 || gadgetN === 0) fail('is not empty but has no items');
  if (n < gadgetN) fail(`n ${n} is smaller than the number of gadget items ${gadgetN}`);
  if (marks > 0 && n === gadgetN) fail(`n ${n} leaves no room for the sampled inputs`);
  if (marks === 0 && gadget['r'] === 0 && n !== gadgetN) {
    fail(`n ${n} differs from the number of items ${gadgetN} of an exact gadget`);
  }
  // outer tau: zero for no sampled input, else a positive weight over a positive count
  if (!Number.isFinite(outerTauNumer) || outerTauNumer < 0) fail(`outer tau numerator ${outerTauNumer}`);
  if ((outerTauDenom === 0) !== (outerTauNumer === 0)) fail('outer tau numerator and denominator disagree');
  if (outerTauDenom > gadgetN) fail(`outer tau denominator ${outerTauDenom} exceeds the gadget items`);
  if (marks > 0 && outerTauDenom === 0) fail('has marked items but no sampled input');
}

/** Options for {@link VarOptUnion}. */
export interface VarOptUnionOptions {
  /** Maximum k of the union's result, 1 <= maxK <= 2^31 - 2. */
  maxK: number;
  /** Source of randomness (default: Math.random). */
  random?: RandomSource;
}

/**
 * Union of {@link VarOptSketch} instances (and Java-style {@link ReservoirItemsSketch} inputs).
 * The result is a valid VarOpt sketch of the combined streams with k at most maxK; it may be
 * smaller when inputs in sampling mode have very different per-item weights.
 *
 * Binary compatible with C++ `var_opt_union<T>` and Java `VarOptItemsUnion<T>`.
 *
 * IMPORTANT: the union's internal "gadget" resembles a VarOpt sketch but is not one; the result
 * is constructed from it by a resolution process in {@link getResult}. The gadget is not
 * modified by that process, so more sketches can be merged afterwards.
 */
export class VarOptUnion<T> {
  private n = 0; // cumulative over all input sketches
  // outer tau is the largest tau of any input sketch
  private outerTauNumer = 0.0; // total weight of all input R-zones where tau = outer_tau
  // total cardinality of the same R-zones, or zero if no input sketch was in estimation mode
  private outerTauDenom = 0;
  private readonly maxK: number;
  private gadget: VarOptSketch<T>;
  private readonly random: RandomSource;

  /**
   * Creates an empty union.
   * @throws RangeError if maxK is not an integer in [1, 2^31 - 2]
   */
  constructor(options: VarOptUnionOptions) {
    checkIntRange('maxK', options.maxK, 1, VAR_OPT_MAX_K);
    this.maxK = options.maxK;
    this.random = options.random ?? defaultRandom;
    this.gadget = VarOptSketch.newGadget<T>(this.maxK, this.random);
  }

  /** Returns the maximum k of the union. */
  getMaxK(): number {
    return this.maxK;
  }

  /** Returns the total number of items presented to the input sketches. */
  getN(): number {
    return this.n;
  }

  /** Returns true if nothing has been merged into the union. */
  isEmpty(): boolean {
    return this.n === 0;
  }

  /**
   * Merges a sketch into the union. Accepts a {@link VarOptSketch} or (like Java) a
   * {@link ReservoirItemsSketch}, whose samples are treated as items of weight n/k. The input
   * sketch is not modified.
   */
  update(sketch: VarOptSketch<T> | ReservoirItemsSketch<T>): void {
    if (!Number.isSafeInteger(this.n + sketch.getN())) {
      throw new RangeError('Item count exceeds the safe integer range');
    }
    // A reservoir's adjusted weights sum to its stream length.
    const weight = sketch instanceof ReservoirItemsSketch ? sketch.getN() : sketch['totalWeight'];
    const totalWeight = checkedWeightSum(this.gadget['totalWeight'], weight);
    if (totalWeight <= Number.MAX_VALUE / 2) {
      this.mergeSketch(sketch);
      return;
    }

    // Individual adjusted weights can overflow through rounding even when their sum is finite.
    const gadget = this.gadget;
    const n = this.n;
    const numer = this.outerTauNumer;
    const denom = this.outerTauDenom;
    this.gadget = gadget.copyAs(false, gadget.getN());
    try {
      this.mergeSketch(sketch);
    } catch (error) {
      this.gadget = gadget;
      this.n = n;
      this.outerTauNumer = numer;
      this.outerTauDenom = denom;
      throw error;
    }
  }

  private mergeSketch(sketch: VarOptSketch<T> | ReservoirItemsSketch<T>): void {
    if (sketch instanceof ReservoirItemsSketch) {
      this.mergeReservoirInto(sketch);
    } else {
      this.mergeItems(sketch);
      this.resolveTau(sketch);
    }
  }

  /** Resets the union to the empty state. */
  reset(): void {
    this.n = 0;
    this.outerTauNumer = 0.0;
    this.outerTauDenom = 0;
    this.gadget.reset();
  }

  /** @internal outer tau = numer / denom, or 0 if no input sketch was in sampling mode. */
  getOuterTau(): number {
    return this.outerTauDenom === 0 ? 0.0 : this.outerTauNumer / this.outerTauDenom;
  }

  private mergeItems(sketch: VarOptSketch<T>): void {
    if (sketch.getN() === 0) return;
    this.n += sketch.getN();
    const g = this.gadget;
    // H region
    sketch.forEachH((item, weight) => g.updateMarked(item, weight, false));
    // Weight-correcting R region iterator
    sketch.forEachRCorrected((item, weight) => g.updateMarked(item, weight, true));
  }

  private resolveTau(sketch: VarOptSketch<T>): void {
    const r = sketch['r'];
    if (r > 0) {
      const sketchTau = sketch.getTau();
      const outerTau = this.getOuterTau();
      const totalWtR = sketch['totalWtR'];
      if (this.outerTauDenom === 0) {
        // detect first estimation mode sketch and grab its tau
        this.outerTauNumer = totalWtR;
        this.outerTauDenom = r;
      } else if (sketchTau > outerTau) {
        // switch to a bigger value of outer_tau
        this.outerTauNumer = totalWtR;
        this.outerTauDenom = r;
      } else if (sketchTau === outerTau) {
        // Ok if previous equality test isn't quite perfect. Mistakes in either direction should
        // be fairly benign. Without conceptually changing outer_tau, update numerator and
        // denominator. In particular, add the total weight of the incoming reservoir.
        this.outerTauNumer = checkedWeightSum(this.outerTauNumer, totalWtR);
        this.outerTauDenom += r;
      }
      // do nothing if sketch's tau is smaller than outer_tau
    }
  }

  private mergeReservoirInto(reservoir: ReservoirItemsSketch<T>): void {
    const reservoirN = reservoir.getN();
    if (reservoirN === 0) return;
    this.n += reservoirN;
    const reservoirK = reservoir.getK();
    const g = this.gadget;
    if (reservoirN <= reservoirK) {
      // exact mode, so just insert and be done
      for (const item of reservoir.getSamples()) g.updateMarked(item, 1.0, false);
    } else {
      // sampling mode. We'll replicate a weight-correcting iterator
      const reservoirTau = reservoir.getImplicitSampleWeight();
      let cumWeight = 0.0;
      const samples = reservoir.getSamples();
      for (let i = 0; i < reservoirK - 1; ++i) {
        g.updateMarked(samples[i]!, reservoirTau, true);
        cumWeight += reservoirTau;
      }
      // correct for any numerical discrepancies with the last item
      g.updateMarked(samples[reservoirK - 1]!, reservoirN - cumWeight, true);

      // resolve tau
      const outerTau = this.getOuterTau();
      if (this.outerTauDenom === 0) {
        this.outerTauNumer = reservoirN;
        this.outerTauDenom = reservoirK;
      } else if (reservoirTau > outerTau) {
        this.outerTauNumer = reservoirN;
        this.outerTauDenom = reservoirK;
      } else if (reservoirTau === outerTau) {
        this.outerTauNumer = checkedWeightSum(this.outerTauNumer, reservoirN);
        this.outerTauDenom += reservoirK;
      }
    }
  }

  /**
   * Returns the union result as a VarOpt sketch. The union is not modified; however, resolving
   * the result may consume randomness.
   *
   * Deviation from C++ and Java: when exact (unsampled) input items are lighter than the tau of
   * the sampled inputs, the reference keeps them in the result's heavy region below tau, which is
   * not a valid VarOpt sketch (C++ then throws on update). Here such a union is resolved by
   * decreasing k, so the result is always valid. In every other case the result is the same as
   * (and serializes byte-identically to) the reference result.
   */
  getResult(): VarOptSketch<T> {
    // If no marked items in H, gadget is already valid mathematically. We can return what is
    // basically just a copy of the gadget.
    if (this.gadget['numMarksInH'] === 0) {
      return this.gadget.copyAs(true, this.n);
    }
    // Copy of gadget. At this point, we know that marked items are present in H. So:
    //   1. Result will necessarily be in estimation mode
    //   2. Marked items currently in H need to be absorbed into reservoir (R)
    const gcopy = this.gadget.copyAs(false, this.n);
    if (!this.detectAndHandleSubcaseOfPseudoExact(gcopy)) {
      this.migrateMarkedItemsByDecreasingK(gcopy);
    }
    return gcopy;
  }

  // this is a condition checked in detectAndHandleSubcaseOfPseudoExact()
  private thereExistUnmarkedHItemsLighterThanTarget(threshold: number): boolean {
    let found = false;
    this.gadget.forEachH((_item, weight, marked) => {
      if (weight < threshold && !marked) found = true;
    });
    return found;
  }

  /**
   * Deviation from C++ and Java (both compute the rule 4 threshold as the tau of the gadget,
   * which is NaN in this pseudo-exact case, so the rule never applies): the threshold is the tau
   * of the result, i.e. the outer tau shared by the marked items moved into R. Otherwise an
   * unmarked (exact) item lighter than that tau stays in H and the result is not a valid VarOpt
   * sketch (C++ throws on its next update). When rule 4 fails, the result is resolved by
   * decreasing k instead. Results where the reference rule works are unchanged (byte-identical).
   */
  private detectAndHandleSubcaseOfPseudoExact(sk: VarOptSketch<T>): boolean {
    const g = this.gadget;
    // gadget is seemingly exact
    const condition1 = g['r'] === 0;
    // but there are marked items in H, so only _pseudo_ exact
    const condition2 = g['numMarksInH'] > 0;
    // if gadget is pseudo-exact and the number of marks equals outer_tau_denom, then we can
    // deduce from the bookkeeping logic of resolveTau() that all estimation mode input sketches
    // must have had the same tau, so we can throw all of the marked items into a common reservoir.
    const condition3 = g['numMarksInH'] === this.outerTauDenom;

    if (!(condition1 && condition2 && condition3)) return false;

    // the marked items must carry the outer tau weight (else the bookkeeping does not describe
    // this gadget: resolve by decreasing k, which does not rely on it)
    let transferredWeight = 0;
    g.forEachH((_item, weight, marked) => {
      if (marked) transferredWeight += weight;
    });
    const tolerance = 1e-10 * Math.max(1, Math.abs(this.outerTauNumer));
    if (Math.abs(transferredWeight - this.outerTauNumer) > tolerance) return false;

    // explicitly enforce rule that items in H should not be lighter than the sketch's tau
    if (this.thereExistUnmarkedHItemsLighterThanTarget(this.getOuterTau())) return false;

    // conditions 1 through 4 hold
    this.markMovingGadgetCoercer(sk, transferredWeight);
    return true;
  }

  /**
   * Directly transfers marked items from the gadget's H into the result's R. Deciding whether that
   * is a valid thing to do is the responsibility of the caller.
   */
  private markMovingGadgetCoercer(sk: VarOptSketch<T>, transferredWeight: number): void {
    const g = this.gadget;
    const resultK = g['h'] + g['r'];
    const hItems: T[] = [];
    const hWeights: number[] = [];
    const rItems: T[] = []; // in fill order, starting at slot resultK and moving left

    // insert R region items, ignoring weights (unreachable: pseudo-exact means r == 0)
    const finalIdx = g.getNumSamples();
    const gData = g['data'];
    for (let idx = g['h'] + 1; idx <= finalIdx; ++idx) rItems.push(gData[idx] as T);

    // insert H region items (the caller checked that the marked ones weigh transferredWeight)
    g.forEachH((item, weight, marked) => {
      if (marked) {
        rItems.push(item);
      } else {
        hItems.push(item);
        hWeights.push(weight);
      }
    });

    if (hItems.length + rItems.length !== resultK) throw new Error('H + R counts must equal k');

    const resultRWeight = g['totalWtR'] + transferredWeight;
    sk.setFromUnionResult(resultK, this.n, hItems, hWeights, rItems, resultRWeight);
  }

  // this is basically a continuation of getResult(), but modifying the input gadget copy
  private migrateMarkedItemsByDecreasingK(gcopy: VarOptSketch<T>): void {
    const rCount = gcopy['r'];
    const hCount = gcopy['h'];
    const k = gcopy.getK();

    // should be ensured by caller
    if (gcopy['numMarksInH'] === 0) throw new Error('unexpectedly found no marked items to migrate');
    // either full (of samples), in pseudo-exact mode, or both
    if (rCount !== 0 && hCount + rCount !== k) throw new Error('invalid gadget state');

    // if non-full and pseudo-exact, change k so that gcopy is full
    if (rCount === 0 && hCount < k) gcopy.forceSetK(hCount);

    // Now k equals the number of samples, so reducing k will increase tau.
    // Also, we know that there are at least 2 samples because 0 or 1 would have been handled
    // by the earlier logic in getResult()
    gcopy.decreaseKBy1();

    // gcopy is now in estimation mode, just like the final result must be (due to marked items)
    if (gcopy.getTau() === 0.0) throw new Error('gadget must be in sampling mode');

    // keep reducing k until all marked items have been absorbed into the reservoir
    while (gcopy['numMarksInH'] > 0) gcopy.decreaseKBy1();

    gcopy.stripMarks();
  }

  // ------------------------------------------------------------------------------------------
  // Serialization
  // ------------------------------------------------------------------------------------------

  /** Returns the number of bytes {@link serialize} would produce with the given SerDe. */
  getSerializedSizeBytes(serde: SerDe<T>): number {
    if (this.n === 0) return PREAMBLE_LONGS_EMPTY << 3;
    return (PREAMBLE_LONGS_NON_EMPTY << 3) + this.gadget.getSerializedSizeBytes(serde);
  }

  /** Serializes the union (including its gadget) in the format shared with C++ and Java. */
  serialize(serde: SerDe<T>): Uint8Array {
    const empty = this.n === 0;
    const w = new ByteWriter();
    w.u8(empty ? PREAMBLE_LONGS_EMPTY : PREAMBLE_LONGS_NON_EMPTY)
      .u8(SER_VER)
      .u8(FAMILY_ID)
      .u8(empty ? EMPTY_FLAG_MASK : 0)
      .u32(this.maxK);
    if (!empty) {
      w.u64n(this.n).f64(this.outerTauNumer).u64n(this.outerTauDenom);
      this.gadget.writeTo(w, serde);
    }
    return w.toBytes();
  }

  /**
   * Deserializes a union produced by this library, C++ or Java.
   * @param options - the item SerDe (and the random source for later operations)
   * @throws SketchFormatError if the bytes are malformed or truncated
   * @throws TypeError if the options or their serde are missing
   */
  static deserialize<T>(bytes: Uint8Array, options: VarOptDeserializeOptions<T>): VarOptUnion<T> {
    const serde = requireSerde(options);
    const rd = new ByteReader(bytes);
    rd.need(8, 'VarOpt union preamble');
    const preambleLongs = rd.u8() & 0x3f;
    const serialVersion = rd.u8();
    const familyId = rd.u8();
    const flags = rd.u8();
    const maxK = rd.u32();

    const isEmpty = (flags & EMPTY_FLAG_MASK) !== 0;
    if (isEmpty) {
      if (preambleLongs !== PREAMBLE_LONGS_EMPTY) {
        throw new SketchFormatError(
          `Possible corruption: Preamble longs must be ${PREAMBLE_LONGS_EMPTY} for an empty sketch. Found: ${preambleLongs}`,
        );
      }
    } else if (preambleLongs !== PREAMBLE_LONGS_NON_EMPTY) {
      throw new SketchFormatError(
        `Possible corruption: Preamble longs must be ${PREAMBLE_LONGS_NON_EMPTY} for a non-empty sketch. Found: ${preambleLongs}`,
      );
    }
    if (familyId !== FAMILY_ID) {
      throw new SketchFormatError(
        `Possible corruption: VarOpt Union family id must be ${FAMILY_ID}. Found: ${familyId}`,
      );
    }
    if (serialVersion !== SER_VER) {
      throw new SketchFormatError(
        `Possible corruption: VarOpt Union serialization version must be ${SER_VER}. Found: ${serialVersion}`,
      );
    }
    if (maxK === 0 || maxK > VAR_OPT_MAX_K) {
      throw new SketchFormatError(`k must be at least 1 and less than 2^31 - 1. Found: ${maxK}`);
    }

    const random = options.random ?? defaultRandom;
    const u = new VarOptUnion<T>({ maxK, random });
    if (isEmpty) return u;

    rd.need((PREAMBLE_LONGS_NON_EMPTY << 3) - 8, 'VarOpt union preamble');
    const n = rd.u64n('items seen');
    const outerTauNumer = rd.f64();
    const outerTauDenom = rd.u64n('outer tau denominator');
    const gadget = VarOptSketch.readFrom(rd, serde, random);
    checkUnionState(maxK, n, outerTauNumer, outerTauDenom, gadget);

    u.n = n;
    u.outerTauNumer = outerTauNumer;
    u.outerTauDenom = outerTauDenom;
    u.gadget = gadget;
    return u;
  }

  /** Returns a human-readable summary of the union (like C++ `to_string()`). */
  toString(): string {
    return (
      '### VarOpt Union SUMMARY:\n' +
      `   n             : ${this.n}\n` +
      `   Max k         : ${this.maxK}\n` +
      `   Gadget Summary:\n` +
      this.gadget.toString() +
      '### END VarOpt Union SUMMARY\n'
    );
  }

  /** @internal Outer tau numerator and denominator (for tests). */
  getOuterTauParts(): { numer: number; denom: number } {
    return { numer: this.outerTauNumer, denom: this.outerTauDenom };
  }
}
