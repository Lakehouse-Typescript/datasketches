/*
 * Generic set operations over Theta-like sketches, shared by the Theta and Tuple families.
 * Ports of datasketches-cpp theta/include/theta_union_base*.hpp, theta_intersection_base*.hpp
 * and theta_set_difference_base*.hpp. Entries are 64-bit keys plus optional summaries; the
 * summary-specific behavior (copying and merging) is supplied by a {@link SummaryHandler}.
 */

import { formatDouble } from '../common/format';
import { computeSeedHash } from '../common/murmur3';
import { ResizeFactor } from '../common/resize-factor';
import { RAW_ENTRIES, type ThetaSetOpInput } from './raw-entries';
import { MAX_THETA, REBUILD_THRESHOLD, lgSizeFromCount } from './theta-constants';
import { EntryBuffer, collectEntries, sortEntries } from './theta-entries';
import { ThetaHashTable } from './theta-hash-table';
import { kthSmallest } from './theta-sort';
import { HI, LO, hiOf, lessThan, loOf, toBigInt, wordsOf } from './theta-words';

/**
 * Summary-specific behavior of set operations (the C++ "policy" plus copy semantics).
 * Theta sketches have no summaries and pass `null` instead.
 * @internal
 */
export interface SummaryHandler<S> {
  /** Returns a copy of an incoming summary to be stored internally or in a result. */
  copy(summary: S): S;
  /** Combines an incoming summary into an internal one; returns the summary to keep. */
  merge(internal: S, incoming: S): S;
}

/**
 * Creates the compact result of a set operation.
 * @internal
 */
export type CompactResultFactory<S, CS> = (
  isEmpty: boolean,
  isOrdered: boolean,
  seedHash: number,
  theta: bigint,
  keys: BigUint64Array,
  summaries: (S | undefined)[] | null,
) => CS;

/**
 * Compact copy of a sketch (C++ compact sketch conversion constructor).
 * @internal
 */
export function compactCopy<S, CS>(
  sketch: ThetaSetOpInput<S>,
  ordered: boolean,
  handler: SummaryHandler<S> | null,
  make: CompactResultFactory<S, CS>,
): CS {
  const isEmpty = sketch.isEmpty();
  let buf: EntryBuffer<S>;
  if (isEmpty) {
    buf = new EntryBuffer<S>(0, handler !== null);
  } else {
    const raw = sketch[RAW_ENTRIES]();
    buf = collectEntries(
      raw.words,
      handler !== null ? raw.summaries : null,
      null,
      handler?.copy.bind(handler),
      sketch.getNumRetained(),
    );
    if (ordered && !sketch.isOrdered()) sortEntries(buf.keys, buf.summaries);
  }
  return make(
    isEmpty,
    sketch.isOrdered() || ordered,
    sketch.getSeedHash(),
    sketch.getTheta64(),
    buf.keys,
    buf.summaries,
  );
}

/**
 * Union of Theta-like sketches (C++ `theta_union_base`).
 * @internal
 */
export class ThetaUnionBase<S, CS> {
  private readonly handler: SummaryHandler<S> | null;
  private readonly make: CompactResultFactory<S, CS>;
  private table: ThetaHashTable<S>;
  private readonly seedHash: number;
  private unionTheta: bigint;

  constructor(
    lgCurSize: number,
    lgNomSize: number,
    rf: ResizeFactor,
    p: number,
    theta: bigint,
    seed: bigint,
    handler: SummaryHandler<S> | null,
    make: CompactResultFactory<S, CS>,
  ) {
    this.handler = handler;
    this.make = make;
    this.table = new ThetaHashTable<S>(lgCurSize, lgNomSize, rf, p, theta, seed, handler !== null);
    this.seedHash = computeSeedHash(seed);
    this.unionTheta = this.table.theta;
  }

  /** Updates the union with a sketch. */
  update(sketch: ThetaSetOpInput<S>): void {
    if (sketch.isEmpty()) return;
    if (sketch.getSeedHash() !== this.seedHash) throw new Error('seed hash mismatch');
    const t = this.table;
    t.isEmpty = false;
    const sketchTheta = sketch.getTheta64();
    if (sketchTheta < this.unionTheta) this.unionTheta = sketchTheta;
    const uHi = hiOf(this.unionTheta);
    const uLo = loOf(this.unionTheta);
    const raw = sketch[RAW_ENTRIES]();
    const words = raw.words;
    const summaries = raw.summaries;
    const handler = this.handler;
    const ordered = sketch.isOrdered();
    const n = words.length >>> 1;
    for (let i = 0; i < n; i++) {
      const lo = words[2 * i + LO]!;
      const hi = words[2 * i + HI]!;
      if ((lo | hi) === 0) continue;
      if (lessThan(hi, lo, uHi, uLo) && lessThan(hi, lo, t.thetaHi, t.thetaLo)) {
        const slot = t.find(hi, lo);
        if (slot < 0) {
          t.insert(~slot, hi, lo, handler !== null ? handler.copy(summaries![i]!) : undefined);
        } else if (handler !== null) {
          t.summaries![slot] = handler.merge(t.summaries![slot]!, summaries![i]!);
        }
      } else if (ordered) {
        break; // early stop
      }
    }
    if (t.theta < this.unionTheta) this.unionTheta = t.theta;
  }

  /** Produces a copy of the current state of the union as a compact sketch. */
  getResult(ordered = true): CS {
    const t = this.table;
    const handler = this.handler;
    if (t.isEmpty) {
      return this.make(
        true,
        true,
        this.seedHash,
        this.unionTheta,
        new BigUint64Array(0),
        handler !== null ? [] : null,
      );
    }
    let theta = this.unionTheta < t.theta ? this.unionTheta : t.theta;
    let filterTheta: bigint | null = this.unionTheta >= t.theta ? null : theta;
    const nominalNum = 2 ** t.lgNomSize;
    // trim to nominal: the new theta is the (k+1)-th smallest key; the entries below it are then
    // collected in table order (as Java does), which is a valid order for an unordered result
    const keys = collectEntries<never>(
      t.words,
      null,
      filterTheta,
      undefined,
      filterTheta === null ? t.numEntries : undefined,
    ).keys;
    const trimmed = keys.length > nominalNum;
    if (trimmed) {
      const words = wordsOf(keys);
      const k = kthSmallest(words, keys.length, nominalNum);
      theta = toBigInt(words[2 * k + HI]!, words[2 * k + LO]!);
      filterTheta = theta;
    }
    let buf: EntryBuffer<S>;
    if (handler === null && !trimmed) {
      buf = new EntryBuffer<S>(0, false);
      buf.keys = keys;
      buf.count = keys.length;
    } else {
      buf = collectEntries(
        t.words,
        handler !== null ? t.summaries : null,
        filterTheta,
        handler?.copy.bind(handler),
      );
    }
    if (ordered) sortEntries(buf.keys, buf.summaries);
    return this.make(t.isEmpty, ordered, this.seedHash, theta, buf.keys, buf.summaries);
  }

  /** The internal hash table (for serialization of the union state). */
  getTable(): ThetaHashTable<S> {
    return this.table;
  }

  /** Theta of the union, which may be lower than the theta of the internal table. */
  getUnionTheta(): bigint {
    return this.unionTheta;
  }

  /** Replaces the state of the union (for deserialization). */
  restoreState(table: ThetaHashTable<S>, unionTheta: bigint): void {
    this.table = table;
    this.unionTheta = unionTheta;
  }

  /** Resets the union to the initial empty state. */
  reset(): void {
    this.table.reset();
    this.unionTheta = this.table.theta;
  }

  /** True if the union has not been given a non-empty sketch since its creation or reset. */
  isEmpty(): boolean {
    return this.table.isEmpty;
  }

  /** A human-readable summary of the state of the union, titled `### <name> summary:`. */
  toString(name: string): string {
    const t = this.table;
    const theta = this.unionTheta < t.theta ? this.unionTheta : t.theta;
    return (
      `### ${name} summary:\n` +
      `   lg nominal size      : ${t.lgNomSize}\n` +
      `   lg current size      : ${t.lgCurSize}\n` +
      `   resize factor        : ${1 << t.rf}\n` +
      `   sampling probability : ${formatDouble(t.p)}\n` +
      `   seed hash            : ${this.seedHash}\n` +
      `   empty?               : ${t.isEmpty}\n` +
      `   entries in table     : ${t.numEntries}\n` +
      `   theta (fraction)     : ${formatDouble(Number(theta) / 2 ** 63)}\n` +
      `   theta (raw 64-bit)   : ${theta}\n` +
      '### End union summary\n'
    );
  }
}

/**
 * Intersection of Theta-like sketches (C++ `theta_intersection_base`).
 * @internal
 */
export class ThetaIntersectionBase<S, CS> {
  private readonly handler: SummaryHandler<S> | null;
  private readonly make: CompactResultFactory<S, CS>;
  private readonly seed: bigint;
  private readonly seedHash: number;
  private isValid = false;
  private table: ThetaHashTable<S>;

  constructor(seed: bigint, handler: SummaryHandler<S> | null, make: CompactResultFactory<S, CS>) {
    this.handler = handler;
    this.make = make;
    this.seed = seed;
    this.seedHash = computeSeedHash(seed);
    this.table = this.newTable(0, 0, MAX_THETA, false);
  }

  private newTable(lgCurSize: number, lgNomSize: number, theta: bigint, isEmpty: boolean): ThetaHashTable<S> {
    return new ThetaHashTable<S>(
      lgCurSize,
      lgNomSize,
      ResizeFactor.X1,
      1,
      theta,
      this.seed,
      this.handler !== null,
      isEmpty,
    );
  }

  /**
   * Updates the intersection with a sketch. The intersection starts from the "universe" set and
   * every update can only reduce it to the overlapping subset.
   */
  update(sketch: ThetaSetOpInput<S>): void {
    let t = this.table;
    if (t.isEmpty) return;
    const sketchEmpty = sketch.isEmpty();
    if (!sketchEmpty && sketch.getSeedHash() !== this.seedHash) throw new Error('seed hash mismatch');
    t.isEmpty = t.isEmpty || sketchEmpty;
    if (t.isEmpty) {
      t.setTheta(MAX_THETA);
    } else {
      const st = sketch.getTheta64();
      if (st < t.theta) t.setTheta(st);
    }
    if (this.isValid && t.numEntries === 0) return;
    const numRetained = sketch.getNumRetained();
    if (numRetained === 0) {
      this.isValid = true;
      this.table = this.newTable(0, 0, t.theta, t.isEmpty);
      return;
    }
    const handler = this.handler;
    const raw = sketch[RAW_ENTRIES]();
    const words = raw.words;
    const summaries = raw.summaries;
    const n = words.length >>> 1;
    if (!this.isValid) {
      // first update, copy the incoming sketch
      this.isValid = true;
      const lgSize = lgSizeFromCount(numRetained, REBUILD_THRESHOLD);
      t = this.table = this.newTable(lgSize, lgSize - 1, t.theta, t.isEmpty);
      for (let i = 0; i < n; i++) {
        const lo = words[2 * i + LO]!;
        const hi = words[2 * i + HI]!;
        if ((lo | hi) === 0) continue;
        const slot = t.find(hi, lo);
        if (slot >= 0) throw new Error('duplicate key, possibly corrupted input sketch');
        t.insert(~slot, hi, lo, handler !== null ? handler.copy(summaries![i]!) : undefined);
      }
      if (t.numEntries !== numRetained)
        throw new Error('num entries mismatch, possibly corrupted input sketch');
    } else {
      // intersection
      const maxMatches = Math.min(t.numEntries, numRetained);
      const matched = new EntryBuffer<S>(maxMatches, handler !== null);
      const ordered = sketch.isOrdered();
      const tHi = t.thetaHi;
      const tLo = t.thetaLo;
      let count = 0;
      for (let i = 0; i < n; i++) {
        const lo = words[2 * i + LO]!;
        const hi = words[2 * i + HI]!;
        if ((lo | hi) === 0) continue;
        if (lessThan(hi, lo, tHi, tLo)) {
          const slot = t.find(hi, lo);
          if (slot >= 0) {
            if (matched.count === maxMatches) {
              throw new Error('max matches exceeded, possibly corrupted input sketch');
            }
            if (handler !== null) {
              matched.push(hi, lo, handler.merge(t.summaries![slot]!, summaries![i]!));
            } else {
              matched.push(hi, lo);
            }
          }
        } else if (ordered) {
          break; // early stop
        }
        ++count;
      }
      if (count > numRetained) {
        throw new Error('more keys than expected, possibly corrupted input sketch');
      } else if (!ordered && count < numRetained) {
        throw new Error('fewer keys than expected, possibly corrupted input sketch');
      }
      const matchCount = matched.count;
      if (matchCount === 0) {
        t = this.table = this.newTable(0, 0, t.theta, t.isEmpty);
        if (t.theta === MAX_THETA) t.isEmpty = true;
      } else {
        const lgSize = lgSizeFromCount(matchCount, REBUILD_THRESHOLD);
        t = this.table = this.newTable(lgSize, lgSize - 1, t.theta, t.isEmpty);
        const mw = matched.words;
        const ms = matched.summaries;
        for (let i = 0; i < matchCount; i++) {
          const lo = mw[2 * i + LO]!;
          const hi = mw[2 * i + HI]!;
          t.insert(~t.find(hi, lo), hi, lo, ms !== null ? ms[i] : undefined);
        }
      }
    }
  }

  /**
   * Produces a copy of the current state of the intersection.
   * @throws Error if {@link update} was never called (the state would be the infinite universe)
   */
  getResult(ordered = true): CS {
    if (!this.isValid) throw new Error('calling getResult() before calling update() is undefined');
    const t = this.table;
    const handler = this.handler;
    let buf: EntryBuffer<S>;
    if (t.numEntries > 0) {
      buf = collectEntries(
        t.words,
        handler !== null ? t.summaries : null,
        null,
        handler?.copy.bind(handler),
        t.numEntries,
      );
      if (ordered) sortEntries(buf.keys, buf.summaries);
    } else {
      buf = new EntryBuffer<S>(0, handler !== null);
    }
    return this.make(t.isEmpty, ordered, this.seedHash, t.theta, buf.keys, buf.summaries);
  }

  /** True if the state of the intersection is defined (update was called at least once). */
  hasResult(): boolean {
    return this.isValid;
  }
}

/**
 * Set difference (A and not B) of Theta-like sketches (C++ `theta_set_difference_base`).
 * Summaries of the result come from A.
 * @internal
 */
export class ThetaSetDifferenceBase<S, CS> {
  private readonly handler: SummaryHandler<S> | null;
  private readonly make: CompactResultFactory<S, CS>;
  private readonly seed: bigint;
  private readonly seedHash: number;

  constructor(seed: bigint, handler: SummaryHandler<S> | null, make: CompactResultFactory<S, CS>) {
    this.handler = handler;
    this.make = make;
    this.seed = seed;
    this.seedHash = computeSeedHash(seed);
  }

  /** Computes A and not B. */
  compute(a: ThetaSetOpInput<S>, b: ThetaSetOpInput<unknown>, ordered: boolean): CS {
    const handler = this.handler;
    if (a.isEmpty() || (a.getNumRetained() > 0 && b.isEmpty()))
      return compactCopy(a, ordered, handler, this.make);
    if (a.getSeedHash() !== this.seedHash) throw new Error('A seed hash mismatch');
    // an empty sketch has no hashes, so its seed hash is meaningless and must be ignored
    if (!b.isEmpty() && b.getSeedHash() !== this.seedHash) throw new Error('B seed hash mismatch');

    const thetaA = a.getTheta64();
    const thetaB = b.getTheta64();
    const theta = thetaA < thetaB ? thetaA : thetaB;
    const tHi = hiOf(theta);
    const tLo = loOf(theta);
    let isEmpty = a.isEmpty();
    const rawA = a[RAW_ENTRIES]();
    const wa = rawA.words;
    const sa = rawA.summaries;
    const copy = handler !== null ? (i: number) => handler.copy(sa![i]!) : (): undefined => undefined;
    const na = wa.length >>> 1;
    const out = new EntryBuffer<S>(a.getNumRetained(), handler !== null);
    const push = (hi: number, lo: number, i: number): void => {
      if (out.count === out.keys.length)
        throw new Error('more keys than expected, possibly corrupted input sketch');
      out.push(hi, lo, copy(i));
    };

    if (b.getNumRetained() === 0) {
      for (let i = 0; i < na; i++) {
        const lo = wa[2 * i + LO]!;
        const hi = wa[2 * i + HI]!;
        if ((lo | hi) !== 0 && lessThan(hi, lo, tHi, tLo)) push(hi, lo, i);
      }
    } else {
      const wb = b[RAW_ENTRIES]().words;
      const nb = wb.length >>> 1;
      if (a.isOrdered() && b.isOrdered()) {
        // sort-based (std::set_difference)
        let i = nextNonZero(wa, 0, na);
        let j = nextNonZero(wb, 0, nb);
        while (i < na) {
          const aLo = wa[2 * i + LO]!;
          const aHi = wa[2 * i + HI]!;
          if (j >= nb) {
            if (lessThan(aHi, aLo, tHi, tLo)) push(aHi, aLo, i);
            i = nextNonZero(wa, i + 1, na);
            continue;
          }
          const bLo = wb[2 * j + LO]!;
          const bHi = wb[2 * j + HI]!;
          if (lessThan(aHi, aLo, bHi, bLo)) {
            if (lessThan(aHi, aLo, tHi, tLo)) push(aHi, aLo, i);
            i = nextNonZero(wa, i + 1, na);
          } else {
            if (!lessThan(bHi, bLo, aHi, aLo)) i = nextNonZero(wa, i + 1, na);
            j = nextNonZero(wb, j + 1, nb);
          }
        }
      } else {
        // hash-based
        const lgSize = lgSizeFromCount(b.getNumRetained(), REBUILD_THRESHOLD);
        // lookups only: sized so that it never needs to grow (theta and seed are not used here)
        const table = new ThetaHashTable<never>(lgSize, lgSize - 1, ResizeFactor.X1, 1, 0n, this.seed, false);
        const bOrdered = b.isOrdered();
        for (let j = 0; j < nb; j++) {
          const lo = wb[2 * j + LO]!;
          const hi = wb[2 * j + HI]!;
          if ((lo | hi) === 0) continue;
          if (lessThan(hi, lo, tHi, tLo)) {
            const slot = table.find(hi, lo);
            if (slot < 0) {
              if (table.numEntries >= b.getNumRetained()) {
                throw new Error('more keys than expected, possibly corrupted input sketch');
              }
              table.insert(~slot, hi, lo);
            }
          } else if (bOrdered) {
            break; // early stop
          }
        }
        // scan A lookup B
        const aOrdered = a.isOrdered();
        for (let i = 0; i < na; i++) {
          const lo = wa[2 * i + LO]!;
          const hi = wa[2 * i + HI]!;
          if ((lo | hi) === 0) continue;
          if (lessThan(hi, lo, tHi, tLo)) {
            if (table.find(hi, lo) < 0) push(hi, lo, i);
          } else if (aOrdered) {
            break; // early stop
          }
        }
      }
    }
    out.finish();
    if (out.count === 0 && theta === MAX_THETA) isEmpty = true;
    if (ordered && !a.isOrdered()) sortEntries(out.keys, out.summaries);
    return this.make(isEmpty, a.isOrdered() || ordered, this.seedHash, theta, out.keys, out.summaries);
  }
}

function nextNonZero(words: Uint32Array, i: number, n: number): number {
  while (i < n && (words[2 * i + LO]! | words[2 * i + HI]!) === 0) i++;
  return i;
}
