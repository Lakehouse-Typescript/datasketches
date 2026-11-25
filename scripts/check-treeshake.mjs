// Verifies that importing one sketch does not pull in the whole library: bundles small apps
// against the built ESM output with esbuild (as an application bundler would) and checks sizes.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const cases = {
  all: `import * as ds from ${JSON.stringify(entry)}; console.log(Object.keys(ds).length);`,
  KllDoublesSketch: `import { KllDoublesSketch } from ${JSON.stringify(entry)}; new KllDoublesSketch().update(1);`,
  UpdateThetaSketch: `import { UpdateThetaSketch } from ${JSON.stringify(entry)}; new UpdateThetaSketch().update(1);`,
  BloomFilter: `import { BloomFilter } from ${JSON.stringify(entry)}; BloomFilter.createByAccuracy(10, 0.1).update(1);`,
  HllSketch: `import { HllSketch } from ${JSON.stringify(entry)}; new HllSketch().update(1);`,
};

const sizes = {};
for (const [name, contents] of Object.entries(cases)) {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'js' },
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    logLevel: 'error',
  });
  sizes[name] = result.outputFiles[0].contents.length;
}
console.table(Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, { 'minified bytes': v }])));
// HLL carries ~70 KB of estimator tables of its own; every other single import must be far smaller
const limits = { KllDoublesSketch: 0.15, UpdateThetaSketch: 0.2, BloomFilter: 0.15, HllSketch: 0.35 };
for (const [name, fraction] of Object.entries(limits)) {
  if (sizes[name] > sizes.all * fraction) {
    throw new Error(`${name} bundle is ${sizes[name]} bytes, more than ${fraction} of the full ${sizes.all}`);
  }
}
console.log('tree-shaking OK');
