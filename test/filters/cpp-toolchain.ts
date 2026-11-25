/*
 * Helpers for compatibility tests that compile small C++ programs (compat/cpp/*.cpp) against the
 * header-only datasketches-cpp library. Used by compat/filters.compat.test.ts and
 * compat/count.compat.test.ts.
 *
 * The datasketches-cpp checkout is $DATASKETCHES_CPP, else a local reference checkout; tests skip
 * when neither exists or g++ is missing.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '../..');

const LOCAL_REFERENCE =
  '/tmp/claude-1000/-home-max--config-Claude-scratch-workspaces-6ce6c75d-8f91-4c85-863a-7a599391ef92-' +
  '76015f60-70ac-4971-b6f0-91641c7d0a23-scratch-2026-11-25-e4817a/66548f2b-a5ce-40c6-98c6-aed528ddc14b/' +
  'scratchpad/ref/datasketches-cpp';

/** Root of a datasketches-cpp checkout ($DATASKETCHES_CPP, else the local reference), if present. */
export function cppSourceDir(): string | undefined {
  const candidates = [process.env['DATASKETCHES_CPP'], LOCAL_REFERENCE];
  for (const dir of candidates) {
    if (dir && existsSync(join(dir, 'common', 'include', 'xxhash64.h'))) return dir;
  }
  return undefined;
}

/** True if g++ can be run. */
export function gxxAvailable(): boolean {
  try {
    execFileSync('g++', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** True if C++ compatibility tests can run (a datasketches-cpp checkout and g++). */
export function cppAvailable(): boolean {
  return cppSourceDir() !== undefined && gxxAvailable();
}

/**
 * Compiles `compat/cpp/<source>` against the given datasketches-cpp include directories
 * (relative to the checkout root, e.g. `['common/include', 'filters/include']`) and returns the
 * path of the executable. Builds are cached in the system temp directory by source content.
 */
export function compileCpp(source: string, includeDirs: string[]): string {
  const cpp = cppSourceDir();
  if (!cpp) throw new Error('no datasketches-cpp checkout available');
  const src = join(ROOT, 'compat', 'cpp', source);
  const digest = createHash('sha256')
    .update(readFileSync(src))
    .update(cpp)
    .update(includeDirs.join(','))
    .digest('hex')
    .slice(0, 16);
  const outDir = join(tmpdir(), 'ds-ts-cpp-build');
  mkdirSync(outDir, { recursive: true });
  const exe = join(outDir, `${source.replace(/\.cpp$/, '')}-${digest}`);
  if (!existsSync(exe)) {
    const tmp = `${exe}.tmp-${process.pid}`;
    const args = ['-std=c++17', '-O2', ...includeDirs.map((d) => `-I${join(cpp, d)}`), src, '-o', tmp];
    execFileSync('g++', args, { stdio: ['ignore', 'ignore', 'inherit'] });
    renameSync(tmp, exe);
  }
  return exe;
}

/** Runs a compiled program and parses its stdout as JSON. */
export function runJson<T = unknown>(exe: string, args: string[] = []): T {
  const out = execFileSync(exe, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return JSON.parse(out) as T;
}
