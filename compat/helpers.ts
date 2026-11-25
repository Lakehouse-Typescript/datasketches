/*
 * Helpers for cross-language compatibility tests (TypeScript -> C++ via the official
 * `datasketches` Python package). See docs/CONVENTIONS.md.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

/** Python interpreter with `datasketches` installed: $DATASKETCHES_PYTHON, else ./.venv/bin/python. */
export function pythonExecutable(): string | undefined {
  const env = process.env['DATASKETCHES_PYTHON'];
  if (env) return env;
  const venv = join(ROOT, '.venv', 'bin', 'python');
  return existsSync(venv) ? venv : undefined;
}

/** True if a Python interpreter with the `datasketches` package is available. */
export function pythonAvailable(): boolean {
  const py = pythonExecutable();
  if (!py) return false;
  try {
    execFileSync(py, ['-c', 'import datasketches'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Creates a fresh temporary directory for sketch files. */
export function tempDir(prefix = 'ds-compat-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Writes bytes to `dir/name` and returns the path. */
export function writeSketch(dir: string, name: string, bytes: Uint8Array): string {
  const p = join(dir, name);
  writeFileSync(p, bytes);
  return p;
}

/** Runs `compat/python/<script>` with the given args and parses its stdout as JSON. */
export function runPython<T = unknown>(script: string, args: string[] = []): T {
  const py = pythonExecutable();
  if (!py) throw new Error('no python with datasketches available');
  const out = execFileSync(py, [join(ROOT, 'compat', 'python', script), ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return JSON.parse(out) as T;
}

/**
 * Root of a datasketches-cpp checkout ($DATASKETCHES_CPP, or the older name $DATASKETCHES_CPP_DIR),
 * or undefined if not available.
 */
export function cppReferenceDir(): string | undefined {
  const dir = process.env['DATASKETCHES_CPP'] ?? process.env['DATASKETCHES_CPP_DIR'];
  return dir && existsSync(join(dir, 'common', 'include')) ? resolve(dir) : undefined;
}

/** Path of the datasketches-java jar ($DATASKETCHES_JAVA_JAR), or undefined if not available. */
export function javaReferenceJar(): string | undefined {
  const jar = process.env['DATASKETCHES_JAVA_JAR'];
  if (!jar || !existsSync(jar)) return undefined;
  try {
    execFileSync('java', ['-version'], { stdio: 'ignore' });
    return resolve(jar);
  } catch {
    return undefined;
  }
}
