import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const config = tseslint.config(
  { ignores: ['dist/**', 'build-tsc/**', 'coverage/**', 'docs/api/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-constant-condition': ['warn', { checkLoops: false }],
      'prefer-const': 'warn',
      eqeqeq: ['warn', 'always'],
    },
  },
  {
    // Library code must run in browsers, Deno, Bun and Node alike: no Node-only APIs.
    files: ['src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'warn',
        { patterns: ['node:*', 'fs', 'path', 'os', 'crypto', 'buffer', 'util'] },
      ],
      // ECMAScript leaves the accuracy of these unspecified, so results would differ between
      // engines (and from the reference): use crExp / crLog / crPow from src/common/cr-math.ts
      'no-restricted-properties': [
        'warn',
        ...['exp', 'log', 'pow', 'log2', 'log10', 'log1p', 'expm1', 'cbrt'].map((property) => ({
          object: 'Math',
          property,
          message: 'Engine-dependent rounding: use the correctly rounded functions in src/common/cr-math.ts.',
        })),
      ],
      'no-restricted-globals': [
        'warn',
        { name: 'Buffer', message: 'Use Uint8Array; Buffer is Node-only.' },
        { name: 'process', message: 'process is Node-only.' },
        { name: 'require', message: 'Use ES imports.' },
        { name: '__dirname', message: 'Node-only.' },
      ],
    },
  },
  {
    // the correctly rounded implementations may delegate special values to Math
    files: ['src/common/cr-math.ts'],
    rules: { 'no-restricted-properties': 'off' },
  },
  {
    // plain JavaScript tooling scripts run under Node
    files: ['bench/**/*.{js,mjs,cjs}', 'scripts/**/*.{js,mjs,cjs,cts}'],
    languageOptions: {
      globals: {
        console: 'readonly',
        process: 'readonly',
        performance: 'readonly',
        URL: 'readonly',
        require: 'readonly',
        module: 'writable',
      },
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['test/**/*.ts', 'compat/**/*.ts', 'bench/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);

// Presets can enable new rules on upgrades. Keep their options and severity overrides.
export default config.map((entry) => {
  if (!entry.rules) {
    return entry;
  }
  const rules = { ...entry.rules };
  for (const [key, setting] of Object.entries(rules)) {
    const [severity, ...options] = Array.isArray(setting) ? setting : [setting];
    if (severity === 'error' || severity === 2) {
      rules[key] = ['warn', ...options];
    }
  }
  return { ...entry, rules };
});
