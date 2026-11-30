import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.ts';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      name: '@demandpro/web',
      environment: 'jsdom',
      setupFiles: ['./src/test_setup.ts'],
    },
  }),
);
