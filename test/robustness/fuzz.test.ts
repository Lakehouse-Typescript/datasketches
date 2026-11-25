/*
 * Deterministic fuzzing of every deserializer (see targets.ts): seeded mutations of fixtures and
 * fresh sketches must either be rejected with SketchFormatError / RangeError (or the documented
 * seed-hash Error) or produce a usable sketch, without hangs or huge allocations. The targets
 * run concurrently in worker threads under a watchdog (harness.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { fuzzTarget, type TargetReport } from './harness';
import { KNOWN_REJECTED_FIXTURES, knownDefectOf } from './known-defects';
import { TARGETS } from './targets';

const reports = new Map<string, TargetReport>();

beforeAll(async () => {
  const all = await Promise.all(TARGETS.map((t) => fuzzTarget(t.name)));
  for (const r of all) reports.set(r.target, r);
}, 120_000);

function describeFailure(f: TargetReport['failures'][number]): string {
  return `${f.kind} x${f.count}: ${f.error} at ${f.where} [${f.item} ${f.how}, variant ${f.variant}] input=${f.inputHex.slice(0, 160)}`;
}

describe('deserializer robustness (seeded fuzzing)', () => {
  it.each(TARGETS.map((t) => t.name))('%s', (name) => {
    const r = reports.get(name)!;
    expect(r.fatal).toBeNull();
    expect(r.total).toBeGreaterThan(500);
    // the original corpus items are accepted, mutants are both accepted and rejected
    expect(r.outcomes['accepted'] ?? 0).toBeGreaterThan(0);
    expect((r.outcomes['SketchFormatError'] ?? 0) + (r.outcomes['RangeError'] ?? 0)).toBeGreaterThan(0);
    const knownRejected = KNOWN_REJECTED_FIXTURES[name] ?? [];
    expect(r.rejected.filter((f) => !knownRejected.includes(f))).toEqual([]);
    // Wall-clock "slow" cases depend on machine load, so they are reported but do not fail the
    // suite; genuine hangs are caught by the harness watchdog (LIMITS.hangMs) and are fatal.
    const slow = r.failures.filter((f) => f.kind === 'slow');
    if (slow.length > 0) console.warn(`[${name}] slow cases:\n${slow.map(describeFailure).join('\n')}`);
    const unexpected = r.failures
      .filter((f) => f.kind !== 'slow' && knownDefectOf(f) === undefined)
      .map(describeFailure);
    expect(unexpected).toEqual([]);
  });
});
