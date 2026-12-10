import { defineConfig } from 'drizzle-kit';

/**
 * Generates SQL migrations from the schema (`pnpm --filter @demandpro/api db:generate`).
 * Triggers and functions cannot be expressed in the schema; they live in hand-written
 * migrations created with `drizzle-kit generate --custom`. The output folder is the one the
 * migrate Lambda bundles (scripts/build_lambda.mjs).
 */
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './drizzle',
});
