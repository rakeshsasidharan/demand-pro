import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { storesFromEnvironment } from '../aws_stores';
import { seedDemoModel } from './seed_model';

const DEFAULT_DIRECTORY = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);

/**
 * `pnpm db:seed`: writes the demo model into the environment the shell points at
 * (`LOG_TABLE_NAME`, `DATA_BUCKET` and AWS credentials), for dev. Safe to run again: it does
 * nothing when the environment already has a model. Locally, `pnpm dev` seeds its in-memory
 * stores itself.
 */
const { values } = parseArgs({ options: { dir: { type: 'string' } } });
const stores = storesFromEnvironment();
if (stores === undefined) {
  console.error(
    'Set LOG_TABLE_NAME and DATA_BUCKET (and AWS credentials) to seed an environment. ' +
      'Local development seeds its in-memory stores when the API starts.',
  );
  process.exit(2);
}
const summary = await seedDemoModel(stores, { directory: values.dir ?? DEFAULT_DIRECTORY });
console.log(
  summary.seeded
    ? `Seeded the demo model: ${summary.scenarios} scenarios, ${summary.intersections} intersections, ${summary.values} values.`
    : 'The environment already has a model; nothing to do.',
);
