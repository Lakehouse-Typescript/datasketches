/*
 * Tests of the generic hash table and set-operation bases with per-entry summaries, the way the
 * Tuple family uses them (C++ theta_update_sketch_base / theta_union_base / ... with a policy).
 */
import { describe, expect, it } from 'vitest';
import { computeSeedHash } from '../../src/common/murmur3';
import { ResizeFactor } from '../../src/common/resize-factor';
import { RAW_ENTRIES, type RawThetaEntries, type ThetaSetOpInput } from '../../src/theta/raw-entries';
import {
  MAX_THETA,
  MIN_LG_ARR,
  startingSubMultiple,
  startingThetaFromP,
} from '../../src/theta/theta-constants';
import { ThetaHashTable } from '../../src/theta/theta-hash-table';
import {
  ThetaIntersectionBase,
  ThetaSetDifferenceBase,
  ThetaUnionBase,
  compactCopy,
  type SummaryHandler,
} from '../../src/theta/theta-set-op-base';
import { HI, LO, toBigInt } from '../../src/theta/theta-words';
import { UpdateThetaSketch } from '../../src/theta/index';

interface Count {
  n: number;
}

const SEED = 9001n;
const SEED_HASH = computeSeedHash(SEED);

/** A minimal tuple-like sketch whose summary counts the updates of each retained key. */
class CountingSketch implements ThetaSetOpInput<Count> {
  readonly table: ThetaHashTable<Count>;
  constructor(lgK: number, rf: ResizeFactor = ResizeFactor.X8, p = 1) {
    const lgCur = startingSubMultiple(lgK + 1, MIN_LG_ARR, rf);
    this.table = new ThetaHashTable<Count>(lgCur, lgK, rf, p, startingThetaFromP(p), SEED, true);
  }
  update(v: number): void {
    const t = this.table;
    if (!t.hashAndScreen(v)) return;
    const slot = t.find(t.hashHi, t.hashLo);
    if (slot < 0) t.insert(~slot, t.hashHi, t.hashLo, { n: 1 });
    else t.summaries![slot]!.n++;
  }
  isEmpty(): boolean {
    return this.table.isEmpty;
  }
  isOrdered(): boolean {
    return this.table.numEntries <= 1;
  }
  getTheta64(): bigint {
    return this.table.isEmpty ? MAX_THETA : this.table.theta;
  }
  getTheta(): number {
    return Number(this.getTheta64()) / 2 ** 63;
  }
  getNumRetained(): number {
    return this.table.numEntries;
  }
  getSeedHash(): number {
    return SEED_HASH;
  }
  [RAW_ENTRIES](): RawThetaEntries<Count> {
    return { keys: this.table.keys, words: this.table.words, summaries: this.table.summaries };
  }
}

interface Result extends ThetaSetOpInput<Count> {
  keys: BigUint64Array;
  summaries: (Count | undefined)[];
  empty: boolean;
  ordered: boolean;
  theta: bigint;
}

function makeResult(
  isEmpty: boolean,
  isOrdered: boolean,
  seedHash: number,
  theta: bigint,
  keys: BigUint64Array,
  summaries: (Count | undefined)[] | null,
): Result {
  const words = new Uint32Array(keys.buffer, keys.byteOffset, keys.length * 2);
  return {
    keys,
    summaries: summaries!,
    empty: isEmpty,
    ordered: isOrdered || keys.length <= 1,
    theta,
    isEmpty: () => isEmpty,
    isOrdered: () => isOrdered || keys.length <= 1,
    getTheta64: () => theta,
    getTheta: () => Number(theta) / 2 ** 63,
    getNumRetained: () => keys.length,
    getSeedHash: () => (isEmpty ? 0 : seedHash),
    [RAW_ENTRIES]: () => ({ keys, words, summaries }),
  };
}

const sumHandler: SummaryHandler<Count> = {
  copy: (s) => ({ n: s.n }),
  merge: (internal, incoming) => {
    internal.n += incoming.n;
    return internal;
  },
};

/** hash of a value -> value, computed with an unscreened table */
function hashOf(v: number): bigint {
  const t = new ThetaHashTable<never>(5, 4, ResizeFactor.X1, 1, MAX_THETA, SEED, false);
  t.hashAndScreen(v);
  return toBigInt(t.hashHi, t.hashLo);
}

function entriesOf(s: ThetaSetOpInput<Count>): Map<bigint, number> {
  const { words, summaries } = s[RAW_ENTRIES]();
  const m = new Map<bigint, number>();
  for (let i = 0; i < words.length / 2; i++) {
    const lo = words[2 * i + LO]!;
    const hi = words[2 * i + HI]!;
    if ((lo | hi) !== 0) m.set(toBigInt(hi, lo), summaries![i]!.n);
  }
  return m;
}

function isSortedKeys(keys: BigUint64Array): boolean {
  for (let i = 1; i < keys.length; i++) if (keys[i - 1]! >= keys[i]!) return false;
  return true;
}

describe('generic hash table with summaries', () => {
  for (const rf of [ResizeFactor.X1, ResizeFactor.X2, ResizeFactor.X8]) {
    it(`summaries stay aligned with keys through resize and rebuild (rf ${rf})`, () => {
      const sk = new CountingSketch(6, rf);
      const expected = new Map<bigint, number>();
      for (let v = 0; v < 3000; v++) expected.set(hashOf(v), (v % 3) + 1);
      for (let r = 0; r < 3; r++) for (let v = 0; v < 3000; v++) if (v % 3 >= r) sk.update(v);
      expect(sk.table.lgCurSize).toBe(7);
      const got = entriesOf(sk);
      expect(got.size).toBe(sk.getNumRetained());
      for (const [k, n] of got) {
        expect(k < sk.getTheta64()).toBe(true);
        expect(n).toBe(expected.get(k));
      }
      // the same keys as a Theta sketch fed with the same values
      const theta = new UpdateThetaSketch({ lgK: 6, resizeFactor: rf });
      for (let r = 0; r < 3; r++) for (let v = 0; v < 3000; v++) if (v % 3 >= r) theta.update(v);
      expect(new Set(got.keys())).toEqual(new Set(theta));
      sk.table.trim();
      expect(sk.getNumRetained()).toBe(64);
      for (const [k, n] of entriesOf(sk)) expect(n).toBe(expected.get(k));
      const clone = sk.table.clone((s) => ({ n: s.n }));
      expect(clone.numEntries).toBe(64);
      sk.table.reset();
      expect(sk.isEmpty()).toBe(true);
      expect(clone.summaries!.filter((s) => s !== undefined).length).toBe(64);
    });
  }
});

describe('generic set operation bases with summaries', () => {
  const a = new CountingSketch(8);
  const b = new CountingSketch(8);
  const expectedA = new Map<bigint, number>();
  const expectedB = new Map<bigint, number>();
  for (let v = 0; v < 4000; v++) {
    for (let r = 0; r <= v % 2; r++) a.update(v);
    expectedA.set(hashOf(v), (v % 2) + 1);
  }
  for (let v = 2000; v < 6000; v++) {
    for (let r = 0; r <= v % 4; r++) b.update(v);
    expectedB.set(hashOf(v), (v % 4) + 1);
  }

  it('union merges the summaries of common keys', () => {
    const u = new ThetaUnionBase<Count, Result>(
      startingSubMultiple(9, MIN_LG_ARR, 3),
      8,
      ResizeFactor.X8,
      1,
      MAX_THETA,
      SEED,
      sumHandler,
      makeResult,
    );
    u.update(a);
    u.update(b);
    for (const ordered of [true, false]) {
      const r = u.getResult(ordered);
      expect(r.keys.length).toBe(256);
      if (ordered) expect(isSortedKeys(r.keys)).toBe(true);
      for (const [k, n] of entriesOf(r)) {
        expect(k < r.theta).toBe(true);
        expect(n).toBe((expectedA.get(k) ?? 0) + (expectedB.get(k) ?? 0));
      }
    }
    // results hold copies: mutating them does not change the union
    const r1 = u.getResult();
    r1.summaries[0]!.n = -1;
    expect(u.getResult().summaries[0]!.n).not.toBe(-1);
  });

  it('intersection merges the summaries of common keys', () => {
    const inter = new ThetaIntersectionBase<Count, Result>(SEED, sumHandler, makeResult);
    inter.update(a);
    inter.update(b);
    const r = inter.getResult();
    expect(isSortedKeys(r.keys)).toBe(true);
    const got = entriesOf(r);
    expect(got.size).toBeGreaterThan(0);
    for (const [k, n] of got) expect(n).toBe(expectedA.get(k)! + expectedB.get(k)!);
    // the inputs are not modified
    for (const [k, n] of entriesOf(a)) expect(n).toBe(expectedA.get(k));
  });

  it('set difference keeps the summaries of A', () => {
    const d = new ThetaSetDifferenceBase<Count, Result>(SEED, sumHandler, makeResult);
    for (const ordered of [true, false]) {
      const r = d.compute(a, b, ordered);
      expect(r.ordered).toBe(ordered);
      for (const [k, n] of entriesOf(r)) {
        expect(expectedB.has(k) && k < b.getTheta64()).toBe(false);
        expect(n).toBe(expectedA.get(k));
      }
    }
    // sort-based path with ordered inputs
    const ca = compactCopy(a, true, sumHandler, makeResult);
    const cb = compactCopy(b, true, sumHandler, makeResult);
    const r = d.compute(ca, cb, true);
    expect([...entriesOf(r)]).toEqual([...entriesOf(d.compute(a, b, true))]);
  });
});
