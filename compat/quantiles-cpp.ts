/*
 * Compiles the reference programs of compat/cpp against the datasketches-cpp checkout located by
 * cppReferenceDir() ($DATASKETCHES_CPP). Used by the quantiles and tdigest compat tests.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cppReferenceDir, tempDir } from './helpers';

/**
 * Compiles `compat/cpp/<source>` with the include directories of the given datasketches-cpp
 * families (plus common). Returns the executable, or undefined if there is no checkout or no C++
 * compiler ($CXX, default g++), so that tests can skip cleanly.
 */
export function compileCppReference(source: string, families: readonly string[]): string | undefined {
  const dir = cppReferenceDir();
  if (dir === undefined) return undefined;
  if (families.some((f) => !existsSync(join(dir, f, 'include')))) return undefined;
  const cxx = process.env['CXX'] || 'g++';
  try {
    execFileSync(cxx, ['--version'], { stdio: 'ignore' });
  } catch {
    return undefined;
  }
  const out = join(tempDir('ds-cpp-'), source.replace(/\.cpp$/, ''));
  execFileSync(cxx, [
    '-std=c++17',
    '-O2',
    `-I${join(dir, 'common', 'include')}`,
    ...families.map((f) => `-I${join(dir, f, 'include')}`),
    resolve(import.meta.dirname, 'cpp', source),
    '-o',
    out,
  ]);
  return out;
}
