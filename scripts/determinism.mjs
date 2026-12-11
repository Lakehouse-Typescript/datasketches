// Prints a fingerprint of results from every sketch family, built from seeded inputs: estimates,
// bounds, ranks, quantiles, error estimates and serialized bytes. The output must be identical on
// every JavaScript engine (compare across Node versions, Deno, Bun, browsers); the library avoids
// engine-dependent math (see src/common/cr-math.ts) so that it is.
import * as ds from '../dist/index.js';

const out = [];
const put = (label, v) => out.push(`${label}=${typeof v === 'number' ? hexOf(v) : String(v)}`);
const f64 = new Float64Array(1);
const u8 = new Uint8Array(f64.buffer);
function hexOf(x) {
  f64[0] = x;
  return Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
}
function bytesHash(b) {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193) >>> 0;
  return `${b.length}:${h.toString(16)}`;
}
const rnd = () => new ds.Xoshiro128Random(12345);

for (const lgK of [8, 12]) {
  const t = new ds.UpdateThetaSketch({ lgK });
  for (let i = 0; i < 50000; i++) t.update(i);
  const c = t.compact();
  for (const sd of [1, 2, 3])
    put(`theta${lgK}.bounds${sd}`, `${hexOf(c.getLowerBound(sd))}/${hexOf(c.getUpperBound(sd))}`);
  put(`theta${lgK}.est`, c.getEstimate());
  put(`theta${lgK}.bytes`, bytesHash(c.serialize()));
  const j = ds.ThetaJaccardSimilarity.jaccard(c, c);
  put(`theta${lgK}.jaccard`, j.map(hexOf).join('/'));
}
for (const n of [0, 1, 7, 33, 1000]) {
  for (const k of [0, 1, Math.floor(n / 3), n]) {
    if (k > n) continue;
    put(
      `bbp.${n}.${k}`,
      `${hexOf(ds.BoundsBinomialProportions.approximateLowerBoundOnP(n, k, 2))}/${hexOf(ds.BoundsBinomialProportions.approximateUpperBoundOnP(n, k, 2))}`,
    );
  }
}
const hll = new ds.HllSketch({ lgConfigK: 12 });
for (let i = 0; i < 100000; i++) hll.update(`u${i}`);
put('hll.est', hll.getEstimate());
put('hll.bounds', `${hexOf(hll.getLowerBound(2))}/${hexOf(hll.getUpperBound(2))}`);
put('hll.bytes', bytesHash(hll.serializeCompact()));
const cpc = new ds.CpcSketch({ lgK: 12 });
for (let i = 0; i < 100000; i++) cpc.update(i);
put('cpc.est', cpc.getEstimate());
put('cpc.bounds', `${hexOf(cpc.getLowerBound(2))}/${hexOf(cpc.getUpperBound(2))}`);
put('cpc.bytes', bytesHash(cpc.serialize()));
for (const [name, sk] of [
  ['kll', new ds.KllDoublesSketch({ k: 200, random: rnd() })],
  ['quantiles', new ds.QuantilesDoublesSketch({ k: 128, random: rnd() })],
  ['req', new ds.ReqFloatsSketch({ k: 12, random: rnd() })],
]) {
  for (let i = 0; i < 100000; i++) sk.update(Math.sqrt(i));
  put(`${name}.q`, [0.01, 0.5, 0.99].map((r) => hexOf(sk.getQuantile(r))).join('/'));
  put(`${name}.r`, hexOf(sk.getRank(100)));
  put(`${name}.bytes`, bytesHash(sk.serialize()));
  if (name !== 'req') put(`${name}.err`, hexOf(sk.getNormalizedRankError(false)));
}
const td = new ds.TDigestDouble({ k: 100 });
for (let i = 0; i < 100000; i++) td.update(Math.sqrt(i));
put('tdigest.q', [0.01, 0.5, 0.99].map((r) => hexOf(td.getQuantile(r))).join('/'));
put('tdigest.bytes', bytesHash(td.serialize()));
const cms = new ds.CountMinSketch({ numHashes: 5, numBuckets: ds.CountMinSketch.suggestNumBuckets(0.01) });
for (let i = 0; i < 10000; i++) cms.update(i % 97);
put('cms.bytes', bytesHash(cms.serialize()));
put('bloom.bits', ds.BloomFilter.suggestNumFilterBits(100000, 0.01));
const vo = new ds.VarOptSketch({ k: 64, random: rnd() });
for (let i = 0; i < 10000; i++) vo.update(i, 1 + (i % 10));
const ss = vo.estimateSubsetSum((x) => x % 7 === 0);
put('varopt.subset', [ss.lowerBound, ss.estimate, ss.upperBound].map(hexOf).join('/'));
const de = new ds.DensitySketch({ k: 32, dim: 2, random: rnd() });
for (let i = 0; i < 2000; i++) de.update([Math.cos(i), Math.sin(i)]);
put('density.est', de.getEstimate([1, 0]));

let h = 0x811c9dc5;
const text = out.join('\n');
for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
const fingerprint = h.toString(16);
console.log(`determinism fingerprint ${fingerprint} (${out.length} results)`);
if (globalThis.process?.argv?.includes('--dump')) console.log(text);
// --check: fail unless this engine reproduces the recorded fingerprint. Update EXPECTED only when
// results change on purpose (and then on every engine at once).
const EXPECTED = '274c5495';
if (globalThis.process?.argv?.includes('--check') && fingerprint !== EXPECTED) {
  throw new Error(`results differ from the recorded fingerprint ${EXPECTED} on this engine`);
}
