/* Shared helpers of the HLL tests (inputs, digests and fixture replay). */
import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { HllSketch, HllUnion, type TgtHllType } from '../../src/hll/index';

const FIXTURES = new URL('../fixtures/hll/', import.meta.url);

/** Reads a JSON fixture of test/fixtures/hll. */
export function readJson<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8')) as T;
}

/** Reads a binary fixture of test/fixtures/hll. */
export function readBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(name, FIXTURES)));
}

/** FNV-1a 64-bit digest as 16 hex digits (computed with exact 32-bit halves). */
export function fnv64(bytes: Uint8Array): string {
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]!) >>> 0;
    // multiply by 0x100000001b3 = 2^40 + 0x1b3 (mod 2^64)
    const loMul = lo * 0x1b3;
    const carry = Math.floor(loMul / 4294967296);
    const newHi = (hi * 0x1b3 + carry + ((lo << 8) >>> 0)) >>> 0;
    lo = loMul >>> 0;
    hi = newHi;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** Anything with HLL update methods (sketch or union). */
export interface Updatable {
  update(value: number | bigint | string | Uint8Array): void;
  updateDouble(value: number): void;
}

/** The "mixed" input of the C++ fixture generator: every update overload. */
export function mixedUpdate(sk: Updatable, i: number): void {
  switch (i % 6) {
    case 0:
      sk.update(i * -7);
      break;
    case 1:
      sk.update(`${i}x`);
      break;
    case 2:
      sk.updateDouble(i + 0.25);
      break;
    case 3:
      sk.update(0xf000000000000000n + BigInt(i));
      break;
    case 4:
      sk.update(new Uint8Array([i & 0xff, (i >>> 8) & 0xff, (i >>> 16) & 0xff, (i >>> 24) & 0xff]));
      break;
    default:
      sk.updateDouble(i);
  }
}

/** Feeds the values [from, to) of the given input kind. */
export function feed(sk: Updatable, input: string, from: number, to: number): void {
  if (input === 'seq') {
    for (let i = from; i < to; i++) sk.update(i);
  } else {
    for (let i = from; i < to; i++) mixedUpdate(sk, i);
  }
}

/** Builds a sketch of the integers [start, start + n). */
export function seqSketch(lgConfigK: number, tgtHllType: TgtHllType, start: number, n: number): HllSketch {
  const sk = new HllSketch({ lgConfigK, tgtHllType });
  feed(sk, 'seq', start, start + n);
  return sk;
}

/** Union op of the fixtures: ["s", lgK, type, start, n, input, full, via], ["v", start, n], ["e"], ["u", lgMaxK, type, ops]. */
export type UnionOp = (string | number | boolean | UnionOp[])[];

/** Builds the input sketch of a "sketch" or nested "union" op. */
export function buildInput(op: UnionOp): HllSketch {
  if (op[0] === 'u') {
    const u = new HllUnion({ lgMaxK: op[1] as number });
    runOps(u, op[3] as UnionOp[]);
    return u.getResult(op[2] as TgtHllType);
  }
  const [, lgK, type, start, n, input, full, via] = op as [
    string,
    number,
    TgtHllType,
    number,
    number,
    string,
    boolean,
    string,
  ];
  const sk = new HllSketch({ lgConfigK: lgK, tgtHllType: type, startFullSize: full });
  feed(sk, input, start, start + n);
  if (via === 'compact') return HllSketch.deserialize(sk.serializeCompact());
  if (via === 'updatable') return HllSketch.deserialize(sk.serializeUpdatable());
  return sk;
}

/** Applies fixture ops to a union; returns the estimates read by "e" ops. */
export function runOps(u: HllUnion, ops: UnionOp[]): number[] {
  const seen: number[] = [];
  for (const op of ops) {
    if (op[0] === 'v') {
      const start = op[1] as number;
      const n = op[2] as number;
      for (let i = start; i < start + n; i++) u.update(i);
    } else if (op[0] === 'e') {
      seen.push(u.getEstimate());
    } else {
      u.update(buildInput(op));
    }
  }
  return seen;
}

/** Observable state of a sketch as recorded by the C++ fixture generator. */
export interface SketchState {
  lgK: number;
  type: number;
  empty: boolean;
  est: number;
  comp: number;
  lb: number[];
  ub: number[];
  cs: number;
  ch: string;
  us: number;
  uh: string;
  rch?: string;
  ruh?: string;
}

/** Collects the state of a TS sketch in the same form. */
export function stateOf(sk: HllSketch): SketchState {
  const c = sk.serializeCompact();
  const u = sk.serializeUpdatable();
  const s: SketchState = {
    lgK: sk.getLgConfigK(),
    type: sk.getTgtHllType(),
    empty: sk.isEmpty(),
    est: sk.getEstimate(),
    comp: sk.getCompositeEstimate(),
    lb: [1, 2, 3].map((d) => sk.getLowerBound(d)),
    ub: [1, 2, 3].map((d) => sk.getUpperBound(d)),
    cs: c.length,
    ch: fnv64(c),
    us: u.length,
    uh: fnv64(u),
  };
  expect(c.length).toBe(sk.getCompactSerializationBytes());
  expect(u.length).toBe(sk.getUpdatableSerializationBytes());
  const rch = fnv64(HllSketch.deserialize(c).serializeCompact());
  const ruh = fnv64(HllSketch.deserialize(u).serializeUpdatable());
  if (rch !== s.ch) s.rch = rch;
  if (ruh !== s.uh) s.ruh = ruh;
  return s;
}

/** Picks the SketchState fields of a fixture record. */
export function pickState(r: SketchState): SketchState {
  const s: SketchState = {
    lgK: r.lgK,
    type: r.type,
    empty: r.empty,
    est: r.est,
    comp: r.comp,
    lb: r.lb,
    ub: r.ub,
    cs: r.cs,
    ch: r.ch,
    us: r.us,
    uh: r.uh,
  };
  if (r.rch !== undefined) s.rch = r.rch;
  if (r.ruh !== undefined) s.ruh = r.ruh;
  return s;
}
