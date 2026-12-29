// Type-checks the published declarations the way an ESM consumer sees them
// (package self-reference through the "exports" map; run after `npm run build`).
import {
  BloomFilter,
  CompactThetaSketch,
  HllSketch,
  KllDoublesSketch,
  KllSketch,
  StringSerDe,
  UpdateThetaSketch,
  VarOptSketch,
  stringComparator,
  type Int64Batch,
  type Int64BatchOptions,
  type SketchInput,
} from 'datasketches';

const input: SketchInput = 'x';
const hll = new HllSketch({ lgConfigK: 12 });
hll.update(input);
const ids: Int64Batch = BigInt64Array.of(9007199254740993n, 0n);
const options: Int64BatchOptions = { validity: Uint8Array.of(1) };
hll.updateInt64s(ids, options);
const estimate: number = hll.getEstimate();

const theta = new UpdateThetaSketch({ lgK: 12 });
theta.update(1n);
theta.updateInt64s(ids, options);
const compact: CompactThetaSketch = theta.compact();
const bytes: Uint8Array = compact.serialize();

const kll = new KllDoublesSketch({ k: 200 });
kll.update(1.5);
const q: number = kll.getQuantile(0.5);
const words = new KllSketch<string>({ comparator: stringComparator });
words.update('a');
const w: string = words.getQuantile(0.5);
words.serialize(new StringSerDe());

const varopt = new VarOptSketch<{ id: number }>({ k: 8 });
varopt.update({ id: 1 }, 2);
const bloom = BloomFilter.createByAccuracy(1000, 0.01);
const seen: boolean = bloom.query('x');

export const results = [estimate, bytes, q, w, seen];
