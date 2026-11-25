import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fdlibmLog } from '../../src/common/bits';

const vectors = JSON.parse(
  readFileSync(new URL('../fixtures/common/fdlibm_log.json', import.meta.url), 'utf8'),
) as [string, string][];

const buf = new DataView(new ArrayBuffer(8));
function fromHex(h: string): number {
  buf.setBigUint64(0, BigInt('0x' + h));
  return buf.getFloat64(0);
}
function toHex(d: number): string {
  buf.setFloat64(0, d);
  return buf.getBigUint64(0).toString(16).padStart(16, '0');
}

describe('fdlibmLog', () => {
  it('is bit-identical to the C++ fdlibm port (Java StrictMath.log)', () => {
    expect(vectors.length).toBeGreaterThan(4000);
    let mismatches = 0;
    for (const [x, y] of vectors) {
      if (toHex(fdlibmLog(fromHex(x))) !== y) mismatches++;
    }
    expect(mismatches).toBe(0);
  });
});
