/*
 * Allocation guard: while active, constructing an ArrayBuffer or typed array larger than
 * the budget throws AllocationBudgetError instead of allocating (and records the violation even
 * if library code catches and rewraps the error).
 *
 * The constructors are wrapped with Proxies on globalThis; library code refers to them as free
 * globals, so the wrappers see every `new Float64Array(n)`, `new ArrayBuffer(n)`, ... it executes.
 */

/** Thrown (instead of allocating) when a single allocation exceeds the budget. */
export class AllocationBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AllocationBudgetError';
  }
}

interface GuardState {
  limitBytes: number;
  maxBytes: number;
  violation: string | null;
}

let state: GuardState | null = null;

const TYPED: [string, number][] = [
  ['Int8Array', 1],
  ['Uint8Array', 1],
  ['Uint8ClampedArray', 1],
  ['Int16Array', 2],
  ['Uint16Array', 2],
  ['Int32Array', 4],
  ['Uint32Array', 4],
  ['Float32Array', 4],
  ['Float64Array', 8],
  ['BigInt64Array', 8],
  ['BigUint64Array', 8],
];

const originals = new Map<string, unknown>();

function check(what: string, bytes: number): void {
  const s = state;
  if (s === null) return;
  if (bytes > s.maxBytes) s.maxBytes = bytes;
  if (bytes > s.limitBytes) {
    const msg = `${what} of ${bytes} bytes exceeds the budget of ${s.limitBytes}`;
    if (s.violation === null) s.violation = msg;
    throw new AllocationBudgetError(msg);
  }
}

function wrap(name: string, bytesPerElement: number, isArray: boolean): void {
  const g = globalThis as Record<string, unknown>;
  const orig = g[name] as (new (...args: unknown[]) => unknown) & ((...args: unknown[]) => unknown);
  originals.set(name, orig);
  const sizeOf = (args: unknown[]): number => {
    const a = args[0];
    if (typeof a !== 'number') return 0;
    if (isArray && args.length !== 1) return 0;
    return a * bytesPerElement;
  };
  g[name] = new Proxy(orig, {
    construct(target, args, newTarget) {
      check(`new ${name}(${String(args[0])})`, sizeOf(args));
      return Reflect.construct(target, args, newTarget === g[name] ? target : newTarget);
    },
    apply(target, thisArg, args) {
      if (isArray) check(`${name}(${String(args[0])})`, sizeOf(args));
      return Reflect.apply(target, thisArg, args);
    },
  });
}

/** Installs the constructor wrappers (idempotent). */
export function installAllocationGuard(): void {
  if (originals.size > 0) return;
  for (const [name, bpe] of TYPED) wrap(name, bpe, false);
  wrap('ArrayBuffer', 1, false);
  // `new Array(n)` is not tracked: V8 creates large ones lazily as sparse arrays
}

/** Restores the original constructors. */
export function uninstallAllocationGuard(): void {
  const g = globalThis as Record<string, unknown>;
  for (const [name, orig] of originals) g[name] = orig;
  originals.clear();
}

/**
 * Runs `fn` with a per-allocation budget. Returns the largest allocation seen and the first
 * violation (if any); exceptions thrown by `fn` propagate.
 */
export function withAllocationBudget<R>(
  limitBytes: number,
  fn: () => R,
): { result: R; maxBytes: number; violation: string | null } {
  const prev = state;
  const s: GuardState = { limitBytes, maxBytes: 0, violation: null };
  state = s;
  try {
    const result = fn();
    return { result, maxBytes: s.maxBytes, violation: s.violation };
  } catch (e) {
    if (s.violation !== null && !(e instanceof AllocationBudgetError)) {
      throw new AllocationBudgetError(`${s.violation} (rethrown as ${String(e)})`);
    }
    throw e;
  } finally {
    state = prev;
  }
}
