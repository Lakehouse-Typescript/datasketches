/*
 * Fuzz runner: builds the deterministic case list of a target (corpus x mutations) and runs it,
 * classifying every outcome. Used inside a worker thread (see harness.ts) so that a hanging
 * case can be detected and the worker terminated; it can also run in-process.
 */
import { SketchFormatError } from '../../src/common/byte-io';
import { AllocationBudgetError, installAllocationGuard, withAllocationBudget } from './alloc-guard';
import { DEFAULT_PLAN, mutate, randomInputs, toHex, type MutationPlan } from './mutations';
import {
  TARGETS,
  fixtureFiles,
  isAllowedDeserializeError,
  isAllowedUseError,
  readFixture,
  targetByName,
  type CorpusItem,
  type Target,
} from './targets';

/** One fuzz case: a (possibly mutated) input for a target and deserializer variant. */
export interface FuzzCase {
  readonly item: string;
  readonly how: string;
  readonly variant: number;
  readonly bytes: Uint8Array;
}

/** A contract violation found by the fuzzer. */
export interface Failure {
  target: string;
  kind: 'deserialize' | 'use' | 'reserialize' | 'unstable' | 'alloc' | 'slow' | 'hang' | 'corpus';
  item: string;
  how: string;
  variant: number;
  error: string;
  where: string;
  inputHex: string;
  /** cases with the same signature */
  count: number;
}

/** Limits of the robustness contract. */
export const LIMITS = {
  /** largest single allocation (bytes) allowed for any input */
  allocBytes: 128 * 1024 * 1024,
  /** a case slower than this is reported (ms; generous so that a loaded machine is not flagged) */
  slowMs: 3000,
  /** the harness terminates a worker whose current case runs longer than this (ms) */
  hangMs: 10000,
};

/** Per-target corpus limits keeping the suite fast. */
export interface CorpusOptions {
  /** fixtures used per target (spread over the size range) */
  maxFixtures: number;
  /** fixtures larger than this many bytes are skipped */
  maxFixtureBytes: number;
  /** foreign fixtures (other families) fed unmutated */
  foreign: number;
  plan: MutationPlan;
}

export const DEFAULT_CORPUS: CorpusOptions = {
  maxFixtures: 8,
  maxFixtureBytes: 24 * 1024,
  foreign: 12,
  plan: DEFAULT_PLAN,
};

function pickSpread<T>(arr: T[], n: number): T[] {
  if (arr.length <= n) return arr;
  if (n <= 0) return [];
  if (n === 1) return [arr[0]!];
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(arr[Math.floor((i * (arr.length - 1)) / (n - 1))]!);
  return out;
}

function tryVariant(t: Target, bytes: Uint8Array, v: number): boolean {
  try {
    const obj = t.deserialize(bytes, t.variants[v]);
    t.exercise(obj, t.variants[v]);
    return true;
  } catch {
    return false;
  }
}

function tryVariants(t: Target, bytes: Uint8Array): number {
  for (let v = 0; v < t.variants.length; v++) if (tryVariant(t, bytes, v)) return v;
  return -1;
}

/** Valid corpus of a target: selected fixtures plus fresh sketches. */
export function buildCorpus(t: Target, opts: CorpusOptions): { corpus: CorpusItem[]; rejected: string[] } {
  const corpus: CorpusItem[] = [];
  const rejected: string[] = [];
  const all = fixtureFiles(t);
  const files = all.filter((f) => f.size <= opts.maxFixtureBytes);
  const chosen = pickSpread(files, opts.maxFixtures);
  for (const name of t.pinned ?? []) {
    const f = all.find((x) => x.name === name);
    if (f === undefined) rejected.push(`missing pinned fixture ${name}`);
    else if (!chosen.includes(f)) chosen.push(f);
  }
  for (const f of chosen) {
    const bytes = readFixture(f.path);
    const hint = t.variantHint?.(f.name) ?? -1;
    const v = hint >= 0 && tryVariant(t, bytes, hint) ? hint : tryVariants(t, bytes);
    if (v < 0) rejected.push(f.name);
    else corpus.push({ name: f.name, bytes, variant: v });
  }
  for (const [name, bytes, v] of t.fresh()) corpus.push({ name, bytes, variant: v });
  return { corpus, rejected };
}

/** Deterministic case list of a target. */
export function buildCases(
  t: Target,
  opts: CorpusOptions = DEFAULT_CORPUS,
): { cases: FuzzCase[]; rejected: string[] } {
  const { corpus, rejected } = buildCorpus(t, opts);
  const cases: FuzzCase[] = [];
  for (const item of corpus) {
    cases.push({ item: item.name, how: 'original', variant: item.variant, bytes: item.bytes });
    for (const m of mutate(item.bytes, `${t.name}/${item.name}`, opts.plan)) {
      cases.push({ item: item.name, how: m.how, variant: item.variant, bytes: m.bytes });
    }
  }
  // images of other families, and random inputs, with every variant
  const foreign = TARGETS.filter((x) => x !== t).flatMap((x) =>
    pickSpread(
      fixtureFiles(x).filter((f) => f.size <= 4096),
      2,
    ),
  );
  for (const f of pickSpread(foreign, opts.foreign)) {
    for (let v = 0; v < t.variants.length; v++) {
      cases.push({ item: `foreign:${f.name}`, how: 'original', variant: v, bytes: readFixture(f.path) });
    }
  }
  for (const m of randomInputs(t.name, 24)) {
    for (let v = 0; v < t.variants.length; v++)
      cases.push({ item: 'random', how: m.how, variant: v, bytes: m.bytes });
  }
  return { cases, rejected };
}

function errorText(e: unknown): string {
  if (e instanceof Error) return `${e.constructor.name}: ${e.message}`;
  return `non-Error thrown: ${String(e)}`;
}

/** First stack frame inside src/ (file:line), or the first frame. */
function errorWhere(e: unknown): string {
  if (!(e instanceof Error) || e.stack === undefined) return '';
  const frames = e.stack.split('\n').slice(1);
  const pick = frames.find((l) => l.includes('/src/')) ?? frames[0] ?? '';
  const m = /(src\/[\w/.-]+:\d+)/.exec(pick) ?? /([\w.-]+\.ts:\d+)/.exec(pick);
  return m ? m[1]! : pick.trim();
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** How a case ended when it did not violate the contract. */
export type Outcome = 'accepted' | 'SketchFormatError' | 'RangeError' | 'seed-hash Error';

/** Runs one case: either a contract violation (without count) or the allowed outcome. */
export function runCase(t: Target, c: FuzzCase): { failure: Omit<Failure, 'count'> } | { outcome: Outcome } {
  const variant = t.variants[c.variant];
  const base = { target: t.name, item: c.item, how: c.how, variant: c.variant, inputHex: toHex(c.bytes) };
  const fail = (kind: Failure['kind'], e: unknown): { failure: Omit<Failure, 'count'> } => ({
    failure: {
      ...base,
      kind: e instanceof AllocationBudgetError ? 'alloc' : kind,
      error: errorText(e),
      where: errorWhere(e),
    },
  });
  const limit = LIMITS.allocBytes;
  const start = performance.now();

  let obj: unknown;
  try {
    obj = withAllocationBudget(limit, () => t.deserialize(c.bytes, variant)).result;
  } catch (e) {
    if (!isAllowedDeserializeError(t, e) || e instanceof AllocationBudgetError) return fail('deserialize', e);
    const outcome: Outcome =
      e instanceof SketchFormatError
        ? 'SketchFormatError'
        : e instanceof RangeError
          ? 'RangeError'
          : 'seed-hash Error';
    return { outcome };
  }

  let ser: Uint8Array;
  try {
    ser = withAllocationBudget(limit, () => t.serialize(obj, variant)).result;
  } catch (e) {
    return fail('reserialize', e);
  }
  try {
    withAllocationBudget(limit, () => t.exercise(obj, variant));
  } catch (e) {
    if (!isAllowedUseError(t, e) || e instanceof AllocationBudgetError) return fail('use', e);
  }
  // the re-serialized image must be readable; then (generation 2 vs 3, so that e.g. NaN payloads
  // may be canonicalized once) serialization must reach a fixed point
  try {
    const ser2 = withAllocationBudget(limit, () => t.serialize(t.deserialize(ser, variant), variant)).result;
    if (t.stable) {
      const ser3 = withAllocationBudget(limit, () =>
        t.serialize(t.deserialize(ser2, variant), variant),
      ).result;
      if (!equalBytes(ser2, ser3)) {
        return {
          failure: {
            ...base,
            kind: 'unstable',
            error: 'serialization does not reach a fixed point',
            where: '',
          },
        };
      }
    }
  } catch (e) {
    return fail('reserialize', e);
  }
  const ms = performance.now() - start;
  if (ms > LIMITS.slowMs) {
    return { failure: { ...base, kind: 'slow', error: `case took ${ms.toFixed(0)} ms`, where: '' } };
  }
  return { outcome: 'accepted' };
}

/** Normalized failure signature used for deduplication. */
export function signature(f: Omit<Failure, 'count'>): string {
  return `${f.target}|${f.kind}|${f.error.replace(/\d+/g, 'N').slice(0, 120)}|${f.where.replace(/:\d+$/, '')}`;
}

/** Message protocol between the worker and the harness. */
export type WorkerMessage =
  | { type: 'failure'; failure: Omit<Failure, 'count'>; signature: string }
  | {
      type: 'done';
      total: number;
      counts: Record<string, number>;
      outcomes: Record<string, number>;
      rejected: string[];
    }
  | { type: 'fatal'; error: string };

/** Worker entry point: runs the cases of one target from `start`, reporting progress in `progress[0]`. */
export function workerMain(data: {
  target: string;
  start: number;
  progress: Int32Array;
  post: (m: WorkerMessage) => void;
}): void {
  installAllocationGuard();
  const t = targetByName(data.target);
  const { cases, rejected } = buildCases(t);
  Atomics.store(data.progress, 1, 1); // started: the watchdog applies from here
  const seen = new Set<string>();
  const counts: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  for (let i = data.start; i < cases.length; i++) {
    Atomics.store(data.progress, 0, i);
    const r = runCase(t, cases[i]!);
    if ('outcome' in r) {
      outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
    } else {
      const f = r.failure;
      const sig = signature(f);
      counts[sig] = (counts[sig] ?? 0) + 1;
      if (!seen.has(sig)) {
        seen.add(sig);
        data.post({ type: 'failure', failure: f, signature: sig });
      }
    }
  }
  Atomics.store(data.progress, 0, cases.length);
  data.post({ type: 'done', total: cases.length, counts, outcomes, rejected });
}
