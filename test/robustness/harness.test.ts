/* Self-tests of the robustness harness: hang detection, allocation guard, determinism. */
import { describe, expect, it } from 'vitest';
import {
  AllocationBudgetError,
  installAllocationGuard,
  uninstallAllocationGuard,
  withAllocationBudget,
} from './alloc-guard';
import { fuzzTarget } from './harness';
import { mutate } from './mutations';
import { buildCases } from './runner';
import { TARGETS, targetByName } from './targets';

describe('robustness harness', () => {
  it('detects hangs and huge allocations, and resumes after a hang', async () => {
    const r = await fuzzTarget('selftest', 300);
    expect(r.fatal).toBeNull();
    const hang = r.failures.find((f) => f.kind === 'hang');
    expect(hang?.how).toBe('trunc:2');
    const alloc = r.failures.find((f) => f.kind === 'alloc');
    expect(alloc?.how).toBe('trunc:3');
    expect(alloc?.error).toMatch(/Float64Array\(268435456\)/);
    // the worker resumed after the hanging case and finished the remaining ones
    expect(r.total).toBe(buildCases(targetByName('selftest')).cases.length);
    expect(r.outcomes['accepted']).toBeGreaterThan(0);
    expect(r.outcomes['SketchFormatError']).toBeGreaterThan(0);
  }, 30_000);

  it('the allocation guard intercepts oversized typed arrays and buffers', () => {
    installAllocationGuard();
    try {
      expect(() => withAllocationBudget(1024, () => new Float64Array(1000))).toThrow(AllocationBudgetError);
      expect(() => withAllocationBudget(1024, () => new ArrayBuffer(4096))).toThrow(AllocationBudgetError);
      const { result, maxBytes } = withAllocationBudget(1024, () => new Uint32Array(16));
      expect(result.length).toBe(16);
      expect(maxBytes).toBe(64);
      expect(new Float64Array(2) instanceof Float64Array).toBe(true);
      // violations are reported even when library code catches and rewraps the error
      expect(() =>
        withAllocationBudget(16, () => {
          try {
            return new Uint8Array(1000);
          } catch {
            throw new RangeError('rewrapped');
          }
        }),
      ).toThrow(AllocationBudgetError);
    } finally {
      uninstallAllocationGuard();
    }
  });

  it('mutations are deterministic and cover truncations, headers, fields, flips and garbage', () => {
    const bytes = new Uint8Array(100).map((_, i) => i);
    const a = mutate(bytes, 'k');
    const b = mutate(bytes, 'k');
    expect(a.map((m) => m.how)).toEqual(b.map((m) => m.how));
    expect(a.every((m, i) => Buffer.from(m.bytes).equals(Buffer.from(b[i]!.bytes)))).toBe(true);
    expect(mutate(bytes, 'other').map((m) => m.how)).not.toEqual(a.map((m) => m.how));
    for (const prefix of ['trunc:', 'set:', 'u32:', 'u16:', 'u64:', 'flip:', 'append:']) {
      expect(
        a.some((m) => m.how.startsWith(prefix)),
        prefix,
      ).toBe(true);
    }
  });

  it('every target has a fixture or fresh corpus', () => {
    for (const t of TARGETS) {
      const { cases } = buildCases(t, {
        maxFixtures: 1,
        maxFixtureBytes: 1024,
        foreign: 0,
        plan: { maxTruncate: 0, headerBytes: 0, fieldBytes: 0, flips: 0, randomTruncations: 0 },
      });
      expect(cases.filter((c) => c.how === 'original').length, t.name).toBeGreaterThan(0);
    }
  });
});
