/*
 * Runs compat/java/cpc_reference.java (the Java reference implementation of CPC) for the
 * Java-backed tests in compat/cpc.compat.test.ts.
 *
 * The jar is located via $DATASKETCHES_JAVA_JAR, falling back to the path of the local reference
 * build; the tests are skipped when `java` or the jar is missing.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const PROGRAM = join(ROOT, 'compat', 'java', 'cpc_reference.java');
const DEFAULT_JAR =
  '/tmp/claude-1000/-home-max--config-Claude-scratch-workspaces-6ce6c75d-8f91-4c85-863a-7a599391ef92-' +
  '76015f60-70ac-4971-b6f0-91641c7d0a23-scratch-2026-11-25-e4817a/66548f2b-a5ce-40c6-98c6-aed528ddc14b/' +
  'scratchpad/ref/datasketches-java/target/datasketches-java-9.2.0-SNAPSHOT.jar';

/** The datasketches-java jar: $DATASKETCHES_JAVA_JAR, else the local reference build, if it exists. */
export function javaJar(): string | undefined {
  const jar = process.env['DATASKETCHES_JAVA_JAR'] || DEFAULT_JAR;
  return existsSync(jar) ? jar : undefined;
}

/** True if `java` runs and the datasketches-java jar exists. */
export function javaAvailable(): boolean {
  if (javaJar() === undefined) return false;
  try {
    execFileSync('java', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** One output line of cpc_reference.java. */
export interface JavaCpcResult {
  name: string;
  ok: boolean;
  /** exception class and message when !ok */
  error?: string;
  numCoupons: number;
  estimate: number;
  lb: number[];
  ub: number[];
  validate: boolean;
  hex: string;
}

/**
 * Runs cpc_reference.java in mode "build" (sketch/union lines in the protocol of
 * compat/cpp/cpc_fixtures.cpp) or "read" (read/union lines naming image files).
 */
export function runJavaCpc(mode: 'build' | 'read', lines: string[]): Map<string, JavaCpcResult> {
  const jar = javaJar();
  if (jar === undefined) throw new Error('datasketches-java jar not found');
  const out = execFileSync('java', ['-cp', jar, PROGRAM, mode], {
    input: lines.join('\n') + '\n',
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 1024,
  });
  const results = new Map<string, JavaCpcResult>();
  for (const line of out.split('\n')) {
    if (line.length === 0) continue;
    const f = line.split(' ');
    const name = f[0]!;
    if (f[1] !== 'ok') {
      results.set(name, {
        name,
        ok: false,
        error: f.slice(2).join(' '),
        numCoupons: 0,
        estimate: NaN,
        lb: [],
        ub: [],
        validate: false,
        hex: '',
      });
      continue;
    }
    results.set(name, {
      name,
      ok: true,
      numCoupons: Number(f[2]),
      estimate: Number(f[3]),
      lb: f.slice(4, 7).map(Number),
      ub: f.slice(7, 10).map(Number),
      validate: f[10] === 'true',
      hex: f[11]!,
    });
  }
  return results;
}
