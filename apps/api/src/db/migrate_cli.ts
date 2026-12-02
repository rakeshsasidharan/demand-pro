import { fileURLToPath } from 'node:url';
import { runMigrations } from '../migrate';
import { createLocalPool } from './local_database';

/**
 * `pnpm db:migrate`: applies the committed migrations to the local database (DATABASE_URL,
 * default the docker-compose database). The same migrations run in AWS from the migrate Lambda
 * (migrate.ts), which the deploy pipeline invokes before it shifts traffic.
 */
const pool = createLocalPool();
try {
  const result = await runMigrations(
    pool,
    fileURLToPath(new URL('../../drizzle', import.meta.url)),
  );
  console.log(
    result.appliedNow === 0
      ? `Database is up to date (${result.appliedTotal} migrations applied).`
      : `Applied ${result.appliedNow} migration(s); ${result.appliedTotal} in total.`,
  );
} finally {
  await pool.end();
}
