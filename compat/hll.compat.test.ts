/*
 * HLL compatibility: sketches and unions serialized by TypeScript are read back by the reference
 * implementation (the official `datasketches` Python package, C++ bindings), which reports their
 * estimates, bounds and re-serialized images, rebuilds the same sketches and unions the images.
 *
 * Known differences of the Python package (datasketches 5.2.0) from the C++ reference this port
 * follows (datasketches-cpp after #521): the bounds for lgConfigK > 12 use RSE constants rounded to
 * 7 digits in 5.2.0 (compared here with a relative tolerance), and 5.2.0 computes the composite
 * estimator with the platform log instead of fdlibm (out-of-order estimates compared with a
 * relative tolerance). The deferred KxQ rebuild of an HLL_8 union gadget sets curMin = 0 and
 * numAtCurMin = number of zero registers (the HLL_8 convention, as in Java), while 5.2.0 stores the
 * minimum register and its count when no register is zero and an estimate was read before the
 * result; for HLL_8 union results these two fields are therefore excluded from the image
 * comparison (such 5.2.0 images are accepted by deserialize). Estimates are unaffected. Finally,
 * 5.2.0 reports a union as empty right after it downsampled an HLL sketch into an empty gadget
 * (fixed in the reference, see HllUnionTest "downsampling merge is not empty"), so the scenarios
 * below never start with a sketch of larger lgConfigK than lgMaxK.
 */
import { describe, expect, it } from 'vitest';
import { pythonAvailable, runPython, tempDir, writeSketch } from './helpers';
import { HllSketch, HllUnion, TgtHllType } from '../src/hll/index';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Described {
  chm: string;
  uhm: string;
  lgK: number;
  type: number;
  empty: boolean;
  est: number;
  lb: number[];
  ub: number[];
  ch: string;
  uh: string;
  cs: number;
  us: number;
  built?: Described;
}

interface UnionResult {
  est: number;
  lb: number[];
  ub: number[];
  empty: boolean;
  lgK: number;
  results: Described[];
}

type ManifestEntry =
  | { kind: 'generate'; prefix: string }
  | { kind: 'sketch'; file: string; build?: { lgK: number; type: number; start: number; n: number } }
  | { kind: 'union'; lgMaxK: number; files: string[]; values: [number, number] | null };

function fnv64(bytes: Uint8Array): string {
  let h = 0xcbf29ce484222325n;
  for (const b of bytes) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, '0');
}

function seq(lgConfigK: number, tgtHllType: TgtHllType, start: number, n: number): HllSketch {
  const sk = new HllSketch({ lgConfigK, tgtHllType });
  for (let i = start; i < start + n; i++) sk.update(i);
  return sk;
}

function expectClose(actual: number, expected: number, relTol: number, msg: string): void {
  if (relTol === 0) {
    expect(actual, msg).toBe(expected);
  } else {
    expect(Math.abs(actual - expected), msg).toBeLessThanOrEqual(Math.abs(expected) * relTol);
  }
}

/** The image without curMin and numAtCurMin of an HLL_8 array. */
function masked(image: Uint8Array): Uint8Array {
  const b = image.slice();
  if (b.length >= 40 && b[0] === 10 && ((b[7]! >>> 2) & 3) === 2) {
    b[6] = 0;
    b.fill(0, 32, 36);
  }
  return b;
}

function expectSame(py: Described, sk: HllSketch, msg: string, maskHll8 = false): void {
  const c = sk.serializeCompact();
  const u = sk.serializeUpdatable();
  expect(py.lgK, msg).toBe(sk.getLgConfigK());
  expect(py.type, msg).toBe(sk.getTgtHllType());
  expect(py.empty, msg).toBe(sk.isEmpty());
  if (maskHll8) {
    expect(py.chm, msg).toBe(fnv64(masked(c)));
    expect(py.uhm, msg).toBe(fnv64(masked(u)));
  } else {
    expect(py.ch, msg).toBe(fnv64(c));
    expect(py.uh, msg).toBe(fnv64(u));
  }
  expect(py.cs, msg).toBe(c.length);
  expect(py.us, msg).toBe(u.length);
  // in-order (HIP / coupon) estimates are plain arithmetic and identical; see the file comment
  const estTol = sk.isOutOfOrderFlag() ? 1e-12 : 0;
  expectClose(py.est, sk.getEstimate(), estTol, `${msg} est`);
  const boundTol = sk.getLgConfigK() > 12 || sk.isOutOfOrderFlag() ? 1e-9 : 0;
  for (let i = 0; i < 3; i++) {
    expectClose(py.lb[i]!, sk.getLowerBound(i + 1), boundTol, `${msg} lb${i + 1}`);
    expectClose(py.ub[i]!, sk.getUpperBound(i + 1), boundTol, `${msg} ub${i + 1}`);
  }
}

describe.skipIf(!pythonAvailable())('HLL compatibility with the reference (Python datasketches)', () => {
  it('sketches serialized by TS are read identically, and built identically, by the reference', () => {
    const dir = tempDir('hll-compat-');
    const manifest: ManifestEntry[] = [];
    const sketches: { sk: HllSketch; name: string }[] = [];
    for (const lgK of [4, 5, 7, 8, 10, 12, 13, 16, 21]) {
      const k = 1 << lgK;
      for (const type of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
        for (const n of [0, 5, 30, 1000, Math.min(8 * k, 1 << 20)]) {
          const sk = seq(lgK, type, 0, n);
          for (const form of ['c', 'u']) {
            const name = `sk_${lgK}_${type}_${n}_${form}.sk`;
            writeSketch(dir, name, form === 'c' ? sk.serializeCompact() : sk.serializeUpdatable());
            manifest.push({ kind: 'sketch', file: name, build: { lgK, type, start: 0, n } });
            sketches.push({ sk, name });
          }
        }
      }
    }
    // other inputs: strings, doubles, bigints, bytes, and full-size sketches
    const mixed = new HllSketch({ lgConfigK: 11, tgtHllType: TgtHllType.HLL_6 });
    for (let i = 0; i < 5000; i++) {
      mixed.update(`s${i}`);
      mixed.updateDouble(i + 0.5);
      mixed.update(BigInt(i) * 0x100000001n);
      mixed.update(new Uint8Array([i & 255, i >>> 8]));
    }
    const full = new HllSketch({ lgConfigK: 9, tgtHllType: TgtHllType.HLL_8, startFullSize: true });
    for (let i = 0; i < 20; i++) full.update(i);
    const emptyFull = new HllSketch({ lgConfigK: 9, tgtHllType: TgtHllType.HLL_4, startFullSize: true });
    for (const [sk, name] of [
      [mixed, 'mixed'],
      [full, 'full'],
      [emptyFull, 'emptyfull'],
    ] as const) {
      for (const form of ['c', 'u']) {
        const file = `${name}_${form}.sk`;
        writeSketch(dir, file, form === 'c' ? sk.serializeCompact() : sk.serializeUpdatable());
        manifest.push({ kind: 'sketch', file });
        sketches.push({ sk, name: file });
      }
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    const out = runPython<Described[]>('hll_verify.py', [dir]);
    expect(out.length).toBe(sketches.length);
    for (let i = 0; i < sketches.length; i++) {
      const { sk, name } = sketches[i]!;
      // the reference deserializes the same image as this port does (a compact SET image is
      // re-inserted into a hash table, so compare the re-serialized images)
      const image = name.endsWith('_c.sk') ? sk.serializeCompact() : sk.serializeUpdatable();
      expectSame(out[i]!, HllSketch.deserialize(image), name);
      if (out[i]!.built) expectSame(out[i]!.built!, sk, `${name} (built by the reference)`);
    }
  });

  it('sketches and union results serialized by the reference are read identically by TS', () => {
    const dir = tempDir('hll-compat-py-');
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify([{ kind: 'generate', prefix: 'py' }]));
    const [files] = runPython<(Described & { file: string })[][]>('hll_verify.py', [dir]);
    expect(files!.length).toBeGreaterThan(100);
    for (const py of files!) {
      const image = new Uint8Array(readFileSync(join(dir, py.file)));
      const sk = HllSketch.deserialize(image);
      expect(sk.getLgConfigK(), py.file).toBe(py.lgK);
      expect(sk.getTgtHllType(), py.file).toBe(py.type);
      expect(sk.isEmpty(), py.file).toBe(py.empty);
      // 5.2.0 uses the platform log in the composite estimator and 7-digit RSE constants
      expectClose(sk.getEstimate(), py.est, sk.isOutOfOrderFlag() ? 1e-12 : 0, `${py.file} est`);
      const boundTol = sk.getLgConfigK() > 12 || sk.isOutOfOrderFlag() ? 1e-9 : 0;
      for (let i = 0; i < 3; i++) {
        expectClose(sk.getLowerBound(i + 1), py.lb[i]!, boundTol, `${py.file} lb`);
        expectClose(sk.getUpperBound(i + 1), py.ub[i]!, boundTol, `${py.file} ub`);
      }
      // the image round trips (a compact SET image is re-inserted into a hash table)
      const again = py.file.endsWith('_c.sk') ? sk.serializeCompact() : sk.serializeUpdatable();
      if (image[0] !== 3 || !py.file.endsWith('_c.sk')) expect(again, py.file).toEqual(image);
    }
  });

  it('unions of TS-serialized sketches give the same results in the reference', () => {
    const dir = tempDir('hll-compat-union-');
    const manifest: ManifestEntry[] = [];
    const expected: HllUnion[] = [];
    let fileNo = 0;
    const scenarios: { lgMaxK: number; inputs: HllSketch[]; values: [number, number] | null }[] = [];
    // modes LIST / SET / HLL, all types, lgK below / at / above lgMaxK, same-lgK and downsampling
    for (const lgMaxK of [8, 10, 12]) {
      for (const t1 of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
        for (const t2 of [TgtHllType.HLL_4, TgtHllType.HLL_6, TgtHllType.HLL_8]) {
          scenarios.push({
            lgMaxK,
            inputs: [seq(lgMaxK, t1, 0, 5000), seq(lgMaxK, t2, 2500, 5000)],
            values: null,
          });
          scenarios.push({
            lgMaxK,
            inputs: [seq(lgMaxK, t2, 2500, 5000), seq(lgMaxK + 2, t1, 0, 30000)],
            values: [100000, 1000],
          });
          scenarios.push({
            lgMaxK,
            inputs: [seq(lgMaxK, t1, 0, 5), seq(lgMaxK - 1, t2, 3, 50)],
            values: null,
          });
          scenarios.push({
            lgMaxK,
            inputs: [seq(lgMaxK, t1, 0, 20), seq(lgMaxK + 1, t2, 0, 20000)],
            values: null,
          });
          scenarios.push({
            lgMaxK,
            inputs: [seq(lgMaxK - 1, t1, 0, 20000), seq(lgMaxK, t2, 0, 7)],
            values: null,
          });
        }
      }
    }
    for (const s of scenarios) {
      const files: string[] = [];
      const u = new HllUnion({ lgMaxK: s.lgMaxK });
      for (const sk of s.inputs) {
        const bytes = fileNo % 2 === 0 ? sk.serializeCompact() : sk.serializeUpdatable();
        const name = `in_${fileNo++}.sk`;
        writeSketch(dir, name, bytes);
        files.push(name);
        u.update(HllSketch.deserialize(bytes));
      }
      if (s.values) for (let i = s.values[0]; i < s.values[0] + s.values[1]; i++) u.update(i);
      manifest.push({ kind: 'union', lgMaxK: s.lgMaxK, files, values: s.values });
      expected.push(u);
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    const out = runPython<UnionResult[]>('hll_verify.py', [dir]);
    expect(out.length).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      const u = expected[i]!;
      const r = out[i]!;
      const msg = `scenario ${i}: ${JSON.stringify(manifest[i])}`;
      expect(r.lgK, msg).toBe(u.getLgConfigK());
      expect(r.empty, msg).toBe(u.isEmpty());
      expectClose(r.est, u.getEstimate(), 1e-12, `${msg} est`);
      for (let t = 0; t < 3; t++) {
        const result = u.getResult(t as TgtHllType);
        expectSame(r.results[t]!, result, `${msg} result ${t}`, t === TgtHllType.HLL_8);
      }
    }
  });
});
