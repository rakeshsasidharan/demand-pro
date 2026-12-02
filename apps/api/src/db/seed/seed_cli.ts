import { createLocalPool } from '../local_database';
import { seedDemoModel } from './demo_model';

/**
 * `pnpm db:seed`: loads the demo model into the local database (run `pnpm db:migrate` first).
 * Safe to re-run: it does nothing when the model is already there.
 */
const pool = createLocalPool();
try {
  const summary = await seedDemoModel(pool);
  console.log(
    summary.seeded
      ? `Seeded the demo model: ${summary.products} products, ${summary.locations} sites, ${summary.weeks} weeks, ${summary.intersections} intersections, ${summary.values} values.`
      : 'The demo model is already seeded; nothing to do.',
  );
} finally {
  await pool.end();
}
