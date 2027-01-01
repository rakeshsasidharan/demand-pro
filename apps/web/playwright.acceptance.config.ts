import { defineConfig, devices } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The end-to-end acceptance suite (tech spec §13, issue #35): the real API, on DynamoDB Local
 * and local-disk blobs, under a production build of the web app served by `vite preview`, whose
 * proxy sends `/api` and `/auth` to that API. The API signs in its fixed dev user (an admin) and
 * seeds a datagen fixture into a table of its own, so every run starts from the same data.
 *
 * - `DEMANDPRO_DYNAMODB_URL`: DynamoDB Local (default `http://127.0.0.1:8001`, as `pnpm db:up`
 *   starts it; CI runs it as a service on port 8000).
 * - `DEMANDPRO_ACCEPTANCE_FIXTURE`: `1k` (default, the committed fixture, every PR), `10k` or
 *   `50k` (both nightly). The last two also need `DEMANDPRO_ACCEPTANCE_SEED_DIR`, the directory
 *   `datagen generate --preset 10k` or `--preset 50k` wrote.
 *
 * The tests edit the seeded data and one of them changes the model, so they run one at a time,
 * in file order, and never retry: a retry would hide a flaky test, and the suite tracks flakes
 * (`e2e/acceptance/flake_report.ts` reads the JSON report).
 */

const API_PORT = Number(process.env['DEMANDPRO_ACCEPTANCE_API_PORT'] ?? 3100);
const WEB_PORT = Number(process.env['DEMANDPRO_ACCEPTANCE_WEB_PORT'] ?? 4273);
const API_ORIGIN = `http://127.0.0.1:${String(API_PORT)}`;
const WEB_ORIGIN = `http://127.0.0.1:${String(WEB_PORT)}`;

const fixture = process.env['DEMANDPRO_ACCEPTANCE_FIXTURE'] ?? '1k';
if (fixture !== '1k' && fixture !== '10k' && fixture !== '50k') {
  throw new Error(`DEMANDPRO_ACCEPTANCE_FIXTURE must be 1k, 10k or 50k, not "${fixture}"`);
}
const seedDirectory =
  fixture === '1k'
    ? fileURLToPath(new URL('../../tools/datagen/fixtures/small/', import.meta.url))
    : process.env['DEMANDPRO_ACCEPTANCE_SEED_DIR'];
if (seedDirectory === undefined || seedDirectory === '') {
  throw new Error(
    `The ${fixture} run needs DEMANDPRO_ACCEPTANCE_SEED_DIR: generate it with ` +
      `\`datagen generate --preset ${fixture} --out <dir>\` first.`,
  );
}

// A fresh table and blob directory per run, so a run never sees an earlier run's edits.
const runId = `${fixture}_${String(Date.now())}`;
const blobDirectory = mkdtempSync(join(tmpdir(), 'demandpro-acceptance-blobs-'));
const importsDirectory = mkdtempSync(join(tmpdir(), 'demandpro-acceptance-imports-'));
const isCi = process.env['CI'] !== undefined;

export default defineConfig({
  testDir: './e2e/acceptance',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: isCi,
  // Seeding a large fixture and drawing its worksheet take longer than the 1k defaults allow.
  timeout: fixture === '50k' ? 180_000 : fixture === '10k' ? 240_000 : 60_000,
  expect: { timeout: fixture === '50k' ? 30_000 : fixture === '10k' ? 20_000 : 10_000 },
  reporter: [
    [isCi ? 'github' : 'list'],
    ['html', { open: 'never', outputFolder: 'playwright-report/acceptance' }],
    ['json', { outputFile: 'test-results/acceptance/results.json' }],
  ],
  outputDir: 'test-results/acceptance/artifacts',
  use: {
    baseURL: WEB_ORIGIN,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'en-US',
    timezoneId: 'UTC',
  },
  // The specs read the seeded fixture to know which members to expect.
  metadata: { fixture, seedDirectory },
  projects: [
    {
      name: `acceptance-${fixture}`,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } },
    },
  ],
  webServer: [
    {
      // The API exactly as `pnpm dev` runs it, but on DynamoDB Local.
      command: 'node_modules/.bin/tsx src/server.ts',
      cwd: fileURLToPath(new URL('../api/', import.meta.url)),
      url: `${API_ORIGIN}/api/health`,
      reuseExistingServer: false,
      timeout: fixture === '50k' ? 900_000 : fixture === '10k' ? 300_000 : 120_000,
      stdout: 'pipe',
      env: {
        PORT: String(API_PORT),
        HOST: '127.0.0.1',
        APP_ORIGIN: WEB_ORIGIN,
        DEMANDPRO_DYNAMODB_URL: process.env['DEMANDPRO_DYNAMODB_URL'] ?? 'http://127.0.0.1:8001',
        DEMANDPRO_LOG_TABLE: `acceptance_${runId}`,
        DEMANDPRO_BLOB_DIR: blobDirectory,
        DEMANDPRO_SEED_DIR: seedDirectory,
        IMPORTS_DIR: importsDirectory,
      },
    },
    {
      // Its own port, so it may run next to the browser tests' preview (`--bypass-lock`).
      command: `node_modules/.bin/vite preview --host 127.0.0.1 --port ${String(WEB_PORT)} --strictPort --bypass-lock`,
      url: WEB_ORIGIN,
      reuseExistingServer: false,
      timeout: 60_000,
      env: { DEMANDPRO_API_ORIGIN: API_ORIGIN },
    },
  ],
});
