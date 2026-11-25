/*
 * Deterministic input generators shared with compat/cpp/tdigest_ref.cpp: a 64-bit LCG (Knuth
 * MMIX constants) and arithmetic-only transforms, so both sides produce identical doubles.
 */

/** Generator specification as written by tdigest_ref.cpp. */
export interface GenSpec {
  kind: 'seq' | 'uniform' | 'dups' | 'irwin' | 'heavy' | 'zeros';
  seed: string;
  n: number;
  a: number;
  b: number;
}

const MASK = (1n << 64n) - 1n;
const MUL = 6364136223846793005n;
const INC = 1442695040888963407n;

class Lcg {
  private s: bigint;
  constructor(seed: bigint) {
    this.s = seed;
  }
  next(): bigint {
    this.s = (this.s * MUL + INC) & MASK;
    return this.s;
  }
  uniform(): number {
    return Number(this.next() >> 11n) * 2 ** -53;
  }
}

/** Generates the values described by a spec. */
export function generate(g: GenSpec): number[] {
  const r = new Lcg(BigInt(g.seed));
  const v: number[] = [];
  for (let i = 0; i < g.n; i++) {
    switch (g.kind) {
      case 'seq':
        v.push(g.a + g.b * i);
        break;
      case 'uniform':
        v.push(g.a + g.b * r.uniform());
        break;
      case 'dups':
        v.push(Math.floor(r.uniform() * g.b) + g.a);
        break;
      case 'irwin': {
        let s = 0;
        for (let j = 0; j < 12; j++) s += r.uniform();
        v.push(g.a + g.b * (s - 6));
        break;
      }
      case 'heavy':
        v.push(g.a + g.b / (r.uniform() + 2 ** -20));
        break;
      case 'zeros': {
        const x = r.next() >> 62n;
        v.push(x === 0n ? 0 : x === 1n ? -0 : x === 2n ? g.a : g.b);
        break;
      }
    }
  }
  return v;
}
