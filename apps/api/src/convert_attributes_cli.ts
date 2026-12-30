import { storesFromEnvironment } from './aws_stores';
import { convertToAttributeModel } from './model_document/convert_attributes_service';

/**
 * `pnpm convert:attributes`: runs the model change `convert-attributes` (tech spec §4.6) on the
 * environment the shell points at (`LOG_TABLE_NAME`, `DATA_BUCKET` and AWS credentials). The
 * deploy runs it once per environment after the API is live. It is a no-op on an empty
 * environment and on a model that is already in the attribute format, so it is safe to run
 * again.
 */
const stores = storesFromEnvironment();
if (stores === undefined) {
  console.error(
    'Set LOG_TABLE_NAME and DATA_BUCKET (and AWS credentials) to convert an environment.',
  );
  process.exit(2);
}
const result = await convertToAttributeModel(process.env['DEMANDPRO_USER'] ?? 'deploy', stores);
if (result.status === 'unchanged') {
  console.log(
    result.reason === 'empty'
      ? 'The environment has no model yet; nothing to convert.'
      : `The model (version ${String(result.modelVersion)}) is already in the attribute format; nothing to do.`,
  );
} else {
  console.log(
    `Converted the model to attribute dimensions (version ${String(result.modelVersion)}).`,
  );
  console.log(result.summary);
}
