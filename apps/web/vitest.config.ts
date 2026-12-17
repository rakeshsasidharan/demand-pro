import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.ts';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      name: '@demandpro/web',
      environment: 'jsdom',
      // `e2e/**/*.spec.ts` are Playwright tests, run by `pnpm e2e`; only the helpers' unit tests run here.
      include: ['src/**/*.test.{ts,tsx}', 'e2e/**/*.test.ts'],
      setupFiles: ['./src/test_setup.ts'],
    },
  }),
);
