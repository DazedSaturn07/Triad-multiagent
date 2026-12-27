import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Attribute cross-workspace calls to the TypeScript they exercise.
const sourcePackages = Object.fromEntries(
  ['contracts', 'core', 'git', 'adapters', 'storage', 'testing'].map((name) => [
    '@triad/' + name,
    resolve(import.meta.dirname, 'packages', name, 'src/index.ts'),
  ]),
);

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['apps/*/src/**/*.{ts,tsx}', 'packages/*/src/**/*.ts'],
      exclude: ['**/*.test.ts', '**/index.ts'],
      reporter: ['text-summary', 'html', 'json-summary'],
      thresholds: {
        lines: 80,
        'apps/desktop/src/main/provider-install.ts': { lines: 65 },
        'apps/desktop/src/main/safe-secret-store.ts': { lines: 75 },
      },
    },
    projects: [
      {
        resolve: { alias: sourcePackages },
        oxc: { jsx: { runtime: 'automatic' } },
        test: {
          name: 'unit',
          include: [
            'packages/*/src/**/*.test.ts',
            'apps/*/src/**/*.test.ts',
            'apps/desktop/tests/**/*.test.tsx',
          ],
          exclude: ['**/*.integration.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'integration',
          include: [
            'packages/*/src/**/*.integration.test.ts',
            'apps/*/src/**/*.integration.test.ts',
          ],
          environment: 'node',
          testTimeout: 60_000,
        },
      },
    ],
  },
});
