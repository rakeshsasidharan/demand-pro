import type { CsvSource } from '../import/source';
import type { ImportReport } from '../import/report';
import type { AttributeModelChangeService } from './attribute_change_service';
import { NotFoundError } from '../model/errors';

/**
 * Imports a main items file into the dimension with `dimensionCode` (tech spec §5, D29): the
 * adapter the `importer items` command and the import job runner share.
 */
export async function importItemsFile(
  service: AttributeModelChangeService,
  actor: string,
  dimensionCode: string,
  source: CsvSource,
  maxIssues?: number,
): Promise<ImportReport> {
  const { document } = await service.current();
  const dimension = document.dimensions.find(
    (candidate) => candidate.kind === 'standard' && candidate.code === dimensionCode,
  );
  if (dimension === undefined) {
    throw new NotFoundError('Dimension', dimensionCode);
  }
  const chunks: string[] = [];
  for await (const chunk of source.open()) {
    chunks.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'),
    );
  }
  const text = chunks.join('');
  const { data } = await service.importMainItems(actor, dimension.id, text, source.name, maxIssues);
  return data;
}
