// Subpath entry points type-check and resolve to the same classes as the root entry.
import { HllSketch as RootHll } from 'datasketches-typescript';
import { HllSketch, TgtHllType } from 'datasketches-typescript/hll';
import { KllDoublesSketch } from 'datasketches-typescript/kll';
import { DEFAULT_SEED, StringSerDe } from 'datasketches-typescript/common';

const a: RootHll = new HllSketch({ lgConfigK: 10, tgtHllType: TgtHllType.HLL_8 });
const q: number = new KllDoublesSketch().getK();
export const values = [a, q, DEFAULT_SEED, new StringSerDe()];
