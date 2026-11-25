/*
 * Defects found by the robustness suite that are not fixed yet. The fuzz test tolerates failures
 * matching these entries (so it stays green) but fails on anything new; each entry has a minimal
 * reproduction marked `it.fails` in defects.test.ts. Remove an entry once its defect is fixed.
 */
import type { Failure } from './runner';

export interface KnownDefect {
  readonly id: string;
  readonly target: string;
  readonly kind: Failure['kind'];
  readonly error: RegExp;
}

export const KNOWN_DEFECTS: readonly KnownDefect[] = [
  // D1-D20 are fixed; their reproductions in defects.test.ts are regression tests now.
];

/** Valid fixtures that the suite cannot use as corpus because exercising them hits a known defect. */
export const KNOWN_REJECTED_FIXTURES: Record<string, readonly string[]> = {};

/** The known defect a failure belongs to, if any. */
export function knownDefectOf(f: Failure): KnownDefect | undefined {
  return KNOWN_DEFECTS.find((d) => d.target === f.target && d.kind === f.kind && d.error.test(f.error));
}
