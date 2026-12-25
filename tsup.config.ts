import { defineConfig } from 'tsup';

// One entry per sketch family plus the root. The ESM build uses code splitting, so the root
// entry re-exports from per-family chunks: with "sideEffects": false a bundler drops every
// family the application does not import. Each family is also published as a subpath
// (e.g. `datasketches/hll`); its ESM entry shares the chunks of the root entry.
const families = [
  'theta',
  'tuple',
  'hll',
  'cpc',
  'kll',
  'quantiles',
  'req',
  'tdigest',
  'frequencies',
  'count',
  'filters',
  'sampling',
  'density',
];

const entry: Record<string, string> = {
  index: 'src/index.ts',
  common: 'src/common/index.ts',
  'error-catalog': 'src/error-catalog.ts',
};
for (const f of families) entry[f] = `src/${f}/index.ts`;

export default defineConfig([
  {
    entry,
    format: ['esm'],
    target: 'es2022',
    dts: true,
    sourcemap: process.env.npm_lifecycle_event !== 'prepack',
    clean: false,
    treeshake: true,
    splitting: true,
    tsconfig: 'tsconfig.build.json',
  },
  {
    // CommonJS has no code splitting, and separate per-family bundles would duplicate classes
    // (breaking instanceof across entry points), so CommonJS subpaths resolve to this one bundle.
    entry: { index: 'src/index.ts' },
    format: ['cjs'],
    target: 'es2022',
    dts: true,
    sourcemap: process.env.npm_lifecycle_event !== 'prepack',
    clean: false,
    treeshake: true,
    splitting: false,
    tsconfig: 'tsconfig.build.json',
  },
]);
