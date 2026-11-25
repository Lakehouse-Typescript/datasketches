/*
 * Runs the fuzz cases of a target in a worker thread (plain Node with TypeScript type stripping)
 * under a watchdog: if the current case makes no progress for LIMITS.hangMs the worker is
 * terminated, the case is reported as a hang, and a new worker resumes after it.
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { LIMITS, buildCases, type Failure, type WorkerMessage } from './runner';
import { toHex } from './mutations';
import { targetByName } from './targets';

const RUNNER_URL = pathToFileURL(join(import.meta.dirname, 'runner.ts')).href;
/** time allowed for loading the modules and building the corpus in a worker (ms) */
const STARTUP_MS = 60_000;

// Worker bootstrap (CommonJS, evaluated): resolves the extension-less relative imports used by
// the sources to .ts files, then loads the runner (Node strips the TypeScript types itself).
const BOOTSTRAP = `
const { registerHooks } = require('node:module');
const { existsSync } = require('node:fs');
const { fileURLToPath } = require('node:url');
const { workerData, parentPort } = require('node:worker_threads');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL &&
        context.parentURL.endsWith('.ts') && !/\\.(ts|js|mjs|cjs|json)$/.test(specifier)) {
      const base = new URL(specifier, context.parentURL).href;
      for (const cand of [base + '.ts', base + '/index.ts']) {
        if (existsSync(fileURLToPath(cand))) return nextResolve(cand, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
import(workerData.runnerUrl)
  .then((m) => m.workerMain({
    target: workerData.target,
    start: workerData.start,
    progress: new Int32Array(workerData.progress),
    post: (msg) => parentPort.postMessage(msg),
  }))
  .catch((e) => parentPort.postMessage({ type: 'fatal', error: String((e && e.stack) || e) }));
`;

/** Result of fuzzing one target. */
export interface TargetReport {
  target: string;
  total: number;
  /** allowed outcomes: accepted / SketchFormatError / RangeError / seed-hash Error */
  outcomes: Record<string, number>;
  failures: Failure[];
  rejected: string[];
  fatal: string | null;
}

function runWorker(
  target: string,
  start: number,
  hangMs: number,
  onFailure: (f: Omit<Failure, 'count'>, sig: string) => void,
): Promise<{ done: WorkerMessage | null; hungAt: number; fatal: string | null }> {
  // [current case index, started flag]; module loading and corpus building are not timed
  const progressBuf = new SharedArrayBuffer(8);
  const progress = new Int32Array(progressBuf);
  progress[0] = start;
  const worker = new Worker(BOOTSTRAP, {
    eval: true,
    workerData: { runnerUrl: RUNNER_URL, target, start, progress: progressBuf },
  });
  return new Promise((resolve) => {
    let last = start;
    let lastChange = Date.now();
    let finished = false;
    const finish = (r: { done: WorkerMessage | null; hungAt: number; fatal: string | null }): void => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      void worker.terminate();
      resolve(r);
    };
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const cur = Atomics.load(progress, 0);
      if (Atomics.load(progress, 1) === 0) {
        lastChange = Date.now();
        if (lastChange - startedAt > STARTUP_MS)
          finish({ done: null, hungAt: -1, fatal: 'worker startup timed out' });
        return;
      }
      if (cur !== last) {
        last = cur;
        lastChange = Date.now();
      } else if (Date.now() - lastChange > hangMs) {
        finish({ done: null, hungAt: cur, fatal: null });
      }
    }, 50);
    worker.on('message', (m: WorkerMessage) => {
      if (m.type === 'failure') onFailure(m.failure, m.signature);
      else if (m.type === 'done') finish({ done: m, hungAt: -1, fatal: null });
      else finish({ done: null, hungAt: -1, fatal: m.error });
    });
    worker.on('error', (e) => finish({ done: null, hungAt: -1, fatal: String(e.stack ?? e) }));
    worker.on('exit', () => finish({ done: null, hungAt: -1, fatal: 'worker exited unexpectedly' }));
  });
}

/** Fuzzes one target in worker threads, restarting after hangs. */
export async function fuzzTarget(target: string, hangMs = LIMITS.hangMs): Promise<TargetReport> {
  const failures = new Map<string, Failure>();
  const onFailure = (f: Omit<Failure, 'count'>, sig: string): void => {
    const prev = failures.get(sig);
    if (prev) prev.count++;
    else failures.set(sig, { ...f, count: 1 });
  };
  let start = 0;
  let total = 0;
  let rejected: string[] = [];
  let outcomes: Record<string, number> = {};
  let fatal: string | null = null;
  for (let restarts = 0; restarts < 20; restarts++) {
    const r = await runWorker(target, start, hangMs, onFailure);
    if (r.fatal !== null) {
      fatal = r.fatal;
      break;
    }
    if (r.done !== null && r.done.type === 'done') {
      total = r.done.total;
      rejected = r.done.rejected;
      outcomes = r.done.outcomes;
      // the worker reports each signature once; restore the per-signature counts
      for (const [sig, n] of Object.entries(r.done.counts)) {
        const f = failures.get(sig);
        if (f) f.count = Math.max(f.count, n);
      }
      break;
    }
    // hang: rebuild the case list here to describe the hanging case, then resume after it
    const { cases } = buildCases(targetByName(target));
    const c = cases[r.hungAt]!;
    onFailure(
      {
        target,
        kind: 'hang',
        item: c.item,
        how: c.how,
        variant: c.variant,
        error: `no progress for ${hangMs} ms`,
        where: '',
        inputHex: toHex(c.bytes),
      },
      `${target}|hang|${c.item}|${c.how}`,
    );
    start = r.hungAt + 1;
  }
  return { target, total, outcomes, failures: [...failures.values()], rejected, fatal };
}
