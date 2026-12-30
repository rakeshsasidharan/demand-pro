import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { storesFromEnvironment } from '../aws_stores';
import { seedDemoModel } from './seed_model';

const DEFAULT_DIRECTORY = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);

/**
 * `pnpm db:seed`: writes the demo model into the environment the shell points at
 * (`LOG_TABLE_NAME`, `DATA_BUCKET` and AWS credentials). Safe to run again: it does nothing
 * when the environment already has a model, unless `--replace` puts the fixture in as a new
 * model version. `--dir` names another datagen fixture folder. `--attributes` converts the seeded model to attribute dimensions. Locally, `pnpm dev` seeds its in-memory
 * stores itself.
 */
const { values } = parseArgs({
  options: {
    dir: { type: 'string' },
    replace: { type: 'boolean', default: false },
    attributes: { type: 'boolean', default: false },
  },
});
const stores = storesFromEnvironment();
if (stores === undefined) {
  console.error(
    'Set LOG_TABLE_NAME and DATA_BUCKET (and AWS credentials) to seed an environment. ' +
      'Local development seeds its in-memory stores when the API starts.',
  );
  process.exit(2);
}
const summary = await seedDemoModel(stores, {
  directory: values.dir ?? DEFAULT_DIRECTORY,
  replace: values.replace,
  attributes: values.attributes,
});
if (!summary.seeded) {
  console.log('The environment already has a model; nothing to do. --replace replaces it.');
} else {
  console.log(
    `Seeded the demo model: ${summary.scenarios} scenarios, ${summary.intersections} intersections, ${summary.values} values.`,
  );
  if (summary.replacedModelKey !== undefined) {
    console.log(`Replaced the model document ${summary.replacedModelKey} (kept in the bucket).`);
  }
}
