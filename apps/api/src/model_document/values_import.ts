import { BLANK_VALUE_CODE } from '@demandpro/domain';
import { csvRow, parseCsvLine } from '../import/csv';
import {
  DEFAULT_MAX_ISSUES,
  IssueLog,
  type ImportIssue,
  type ImportReport,
} from '../import/report';
import { NotFoundError } from '../model/errors';
import { allocateAttributeIds, type AttributeModelDocument } from './attribute_document';
import { standardDimension } from './attribute_changes';

/**
 * The attribute value file (tech spec §5, #226): one file per attribute, `code,description`.
 *
 * - A code the list does not have is added, described by the description (the code when the
 *   cell is empty). A code it has gets the description of the file when that differs; an empty
 *   description leaves it as it is. Codes never change (D16).
 * - Values left out of the file keep what they have. The import never deletes.
 * - The blank value `-` cannot be in the file: it stands for blank in every list.
 * - Any problem aborts the import and changes nothing; it is reported with file row numbers.
 */
export interface ValuesImportResult {
  readonly document: AttributeModelDocument;
  readonly report: ImportReport;
}

const MAX_CODE = 100;
const MAX_DESCRIPTION = 200;

export function importAttributeValues(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
  text: string,
  fileName = 'values.csv',
  maxIssues = DEFAULT_MAX_ISSUES,
): ValuesImportResult {
  const started = Date.now();
  const { index, dimension } = standardDimension(document, dimensionId);
  const at = dimension.attributes.findIndex((candidate) => candidate.id === attributeId);
  const attribute = dimension.attributes[at];
  if (attribute === undefined) {
    throw new NotFoundError('Attribute', attributeId);
  }
  const issues = new IssueLog(maxIssues);
  const issue = (row: number, reason: string, column?: string): void => {
    issues.add({ file: fileName, row, reason, ...(column === undefined ? {} : { column }) });
  };
  const stats = { valuesCreated: 0, valuesUpdated: 0, rows: 0 };
  const report = (ok: boolean): ImportReport => ({
    type: 'attribute_values',
    ok,
    issues: issues.issues as readonly ImportIssue[],
    totalIssues: issues.total,
    truncated: issues.truncated,
    stats,
    durationMs: Date.now() - started,
  });

  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') {
    lines.pop();
  }
  const first = lines[0];
  if (first === undefined || first.trim() === '') {
    issue(0, 'the file is empty: a header row `code,description` is required');
    return { document, report: report(false) };
  }
  let header: string[];
  try {
    header = parseCsvLine(first.replace(/^\uFEFF/, '')).map((name) => name.trim());
  } catch (error) {
    issue(1, `the header is not valid CSV: ${(error as Error).message}`);
    return { document, report: report(false) };
  }
  if (
    header[0] !== 'code' ||
    (header.length > 1 && header[1] !== 'description') ||
    header.length > 2
  ) {
    issue(1, 'the header must be `code,description`');
    return { document, report: report(false) };
  }

  const { values } = attribute;
  const list = {
    ids: [...values.ids],
    codes: [...values.codes],
    descriptions: [...values.descriptions],
    sortOrders: [...values.sortOrders],
  };
  const rowOfCode = new Map(list.codes.map((code, row) => [code, row]));
  let counters = document;
  let nextSort = Math.max(-1, ...list.sortOrders) + 1;
  const seen = new Set<string>();

  for (let line = 1; line < lines.length; line += 1) {
    const raw = lines[line] as string;
    if (raw.trim() === '') {
      continue;
    }
    const row = line + 1;
    stats.rows += 1;
    let fields: string[];
    try {
      fields = parseCsvLine(raw);
    } catch (error) {
      issue(row, `not valid CSV: ${(error as Error).message}`);
      continue;
    }
    if (fields.length !== header.length) {
      issue(row, `expected ${String(header.length)} columns, found ${String(fields.length)}`);
      continue;
    }
    const code = (fields[0] as string).trim();
    const description = (fields[1] ?? '').trim();
    if (code === '') {
      issue(row, 'the code is empty', 'code');
      continue;
    }
    if (code === BLANK_VALUE_CODE) {
      issue(
        row,
        `${BLANK_VALUE_CODE} stands for blank in every list and cannot be in the file`,
        'code',
      );
      continue;
    }
    if (code.length > MAX_CODE) {
      issue(row, `the code is longer than ${String(MAX_CODE)} characters`, 'code');
      continue;
    }
    if (description.length > MAX_DESCRIPTION) {
      issue(
        row,
        `the description is longer than ${String(MAX_DESCRIPTION)} characters`,
        'description',
      );
      continue;
    }
    if (seen.has(code)) {
      issue(row, `duplicate code ${code}: it already appears in this file`, 'code');
      continue;
    }
    seen.add(code);
    const known = rowOfCode.get(code);
    if (known === undefined) {
      const allocated = allocateAttributeIds(counters, 'value', 1);
      counters = allocated.document;
      rowOfCode.set(code, list.ids.length);
      list.ids.push(allocated.ids[0] as string);
      list.codes.push(code);
      list.descriptions.push(description === '' ? code : description);
      list.sortOrders.push(nextSort);
      nextSort += 1;
      stats.valuesCreated += 1;
    } else if (description !== '' && list.descriptions[known] !== description) {
      list.descriptions[known] = description;
      stats.valuesUpdated += 1;
    }
  }
  if (issues.total > 0) {
    return { document, report: report(false) };
  }
  if (stats.valuesCreated === 0 && stats.valuesUpdated === 0) {
    return { document, report: report(true) };
  }
  const next = {
    ...dimension,
    attributes: dimension.attributes.map((existing, position) =>
      position === at ? { ...existing, values: list } : existing,
    ),
  };
  return {
    document: {
      ...counters,
      dimensions: document.dimensions.map((existing, position) =>
        position === index ? next : existing,
      ),
    },
    report: report(true),
  };
}

/** The value file of an attribute: the file `importAttributeValues` reads back unchanged. */
export function exportAttributeValues(
  document: AttributeModelDocument,
  dimensionId: string,
  attributeId: string,
): string {
  const { dimension } = standardDimension(document, dimensionId);
  const attribute = dimension.attributes.find((candidate) => candidate.id === attributeId);
  if (attribute === undefined) {
    throw new NotFoundError('Attribute', attributeId);
  }
  const { values } = attribute;
  const order = values.ids
    .map((_, row) => row)
    .filter((row) => values.codes[row] !== BLANK_VALUE_CODE)
    .sort((a, b) => (values.sortOrders[a] as number) - (values.sortOrders[b] as number));
  const lines = [
    csvRow(['code', 'description']),
    ...order.map((row) => csvRow([values.codes[row], values.descriptions[row]])),
  ];
  return `${lines.join('\n')}\n`;
}
