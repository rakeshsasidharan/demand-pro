import type { CsvSource } from '../import/source';
import type { ImportReport } from '../import/report';
import type { AttributeModelChangeService } from './attribute_change_service';
import { NotFoundError } from '../model/errors';
import type { StandardAttributeDimension } from './attribute_document';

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
  const text = await readText(source);
  const { data } = await service.importMainItems(actor, dimension.id, text, source.name, maxIssues);
  return data;
}

/**
 * Imports an attribute value file (`code,description`, tech spec §5) into the attribute with
 * `attributeCode` of the dimension with `dimensionCode`. Value lists go in before the main items
 * files, which name only values the lists have (#264).
 */
export async function importAttributeValuesFile(
  service: AttributeModelChangeService,
  actor: string,
  dimensionCode: string,
  attributeCode: string,
  source: CsvSource,
  maxIssues?: number,
): Promise<ImportReport> {
  const { document } = await service.current();
  const dimension = document.dimensions.find(
    (candidate): candidate is StandardAttributeDimension =>
      candidate.kind === 'standard' && candidate.code === dimensionCode,
  );
  if (dimension === undefined) {
    throw new NotFoundError('Dimension', dimensionCode);
  }
  const attribute = dimension.attributes.find((candidate) => candidate.code === attributeCode);
  if (attribute === undefined) {
    throw new NotFoundError('Attribute', attributeCode);
  }
  const text = await readText(source);
  const { data } = await service.importAttributeValues(
    actor,
    dimension.id,
    attribute.id,
    text,
    source.name,
    maxIssues,
  );
  return data;
}

async function readText(source: CsvSource): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of source.open()) {
    chunks.push(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'),
    );
  }
  return chunks.join('');
}
