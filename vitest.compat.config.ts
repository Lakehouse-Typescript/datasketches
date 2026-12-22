import { defineConfig } from 'vitest/config';

// Cross-language compatibility tests: TypeScript-serialized sketches are read back by the
// reference C++ implementation (via the official `datasketches` Python package).
// Requires DATASKETCHES_PYTHON to point at a Python interpreter with `datasketches` installed.
export default defineConfig({
  test: {
    include: ['compat/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
