import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'infra',
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Synthesising several stacks is CPU-bound and can take a few seconds on CI.
    testTimeout: 60_000,
  },
});
