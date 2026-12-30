import { defineConfig, devices } from '@playwright/test';

const PORT = 4173;
const ORIGIN = `http://127.0.0.1:${PORT}`;

/**
 * Browser tests for the app shell (UI spec 3, 7, 8). They run against `vite preview` of a
 * production build, so the real Tailwind CSS is tested, and against a fake backend
 * (`e2e/support`): no database, no AWS. `pnpm e2e` builds first.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  // The acceptance suite runs the real API on DynamoDB Local (`playwright.acceptance.config.ts`).
  testIgnore: 'acceptance/**',
  fullyParallel: true,
  forbidOnly: process.env['CI'] !== undefined,
  retries: process.env['CI'] === undefined ? 0 : 1,
  reporter:
    process.env['CI'] === undefined
      ? [['list'], ['html', { open: 'never' }]]
      : [['github'], ['html', { open: 'never' }]],
  // Screenshots compare against baselines kept next to each spec, one set per project.
  snapshotPathTemplate: '{testDir}/__screenshots__/{testFilePath}/{arg}-{projectName}{ext}',
  expect: {
    toHaveScreenshot: {
      // System fonts differ a little between machines; layout must not.
      maxDiffPixelRatio: 0.02,
      animations: 'disabled',
    },
  },
  use: {
    baseURL: ORIGIN,
    // Traces are kept only for a failure that is retried, which is when they help.
    trace: 'on-first-retry',
    // A fixed locale and time zone keep any formatted text the same everywhere.
    locale: 'en-US',
    timezoneId: 'UTC',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: {
    command: `pnpm exec vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: ORIGIN,
    reuseExistingServer: process.env['CI'] === undefined,
    timeout: 60_000,
  },
});
