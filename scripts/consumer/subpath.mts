// Subpath entry points type-check and resolve to the same classes as the root entry.
import { HllSketch as RootHll } from 'datasketches';
import { HllSketch, TgtHllType } from 'datasketches/hll';
import { KllDoublesSketch } from 'datasketches/kll';
import { DEFAULT_SEED, StringSerDe } from 'datasketches/common';

const a: RootHll = new HllSketch({ lgConfigK: 10, tgtHllType: TgtHllType.HLL_8 });
const q: number = new KllDoublesSketch().getK();
export const values = [a, q, DEFAULT_SEED, new StringSerDe()];
