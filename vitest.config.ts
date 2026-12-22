import { defineConfig } from 'vitest/config';

// Coverage instrumentation slows the heaviest validation tests down by ~25x.
const coverage = process.argv.some((a) => a === '--coverage' || a.startsWith('--coverage.'));

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    maxWorkers: 2,
    testTimeout: coverage ? 600_000 : 60_000,
    hookTimeout: coverage ? 600_000 : 120_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
      // measured at 98.4 / 92.8 / 98.5 / 96.8; fail if coverage regresses
      thresholds: { lines: 98, branches: 92, functions: 98, statements: 96 },
    },
  },
});
