import {
  BLANK_VALUE_CODE,
  MAIN_ITEM_ATTRIBUTE_CODE,
  MAX_ATTRIBUTES_PER_DIMENSION,
} from '@demandpro/domain';
import { csvRow, parseCsvLine } from '../import/csv';
import {
  DEFAULT_MAX_ISSUES,
  IssueLog,
  type ImportIssue,
  type ImportReport,
} from '../import/report';
import {
  allocateAttributeIds,
  type AttributeModelDocument,
  type DocumentAttribute,
  type StandardAttributeDimension,
} from './attribute_document';
import { standardDimension } from './attribute_changes';

/**
 * The `items` import (tech spec §5, D29): one file per dimension. `code` and `name` are the main
 * item's; every other column is headed by an attribute code and holds value codes.
 *
 * - A header that names no attribute of the dimension adds one, with the header as its code
 *   and name. A value code the list does not have yet is added, with the code as its
 *   description. A blank cell is `-`.
 * - A row whose code is a new main item adds it; a row whose code exists updates its name and
 *   its values for the columns in the file (a D29 change: its values move to the new groups).
 * - Attributes left out of the file, and main items left out of it, keep what they have. The
 *   import never deletes.
 * - Any problem aborts the import and changes nothing; it is reported with file row numbers.
 */
export interface ItemsImportResult {
  readonly document: AttributeModelDocument;
  readonly report: ImportReport;
}

const REQUIRED = ['code', 'name'] as const;

interface WorkingAttribute {
  readonly attribute: DocumentAttribute;
  /** Whether the file adds it to the dimension. */
  readonly created: boolean;
}

/** Reads and applies a main items file onto the dimension; the document is left alone on error. */
export function importMainItems(
  document: AttributeModelDocument,
  dimensionId: string,
  text: string,
  fileName = 'items.csv',
  maxIssues = DEFAULT_MAX_ISSUES,
): ItemsImportResult {
  const started = Date.now();
  const issues = new IssueLog(maxIssues);
  const issue = (row: number, reason: string, column?: string): void => {
    issues.add({ file: fileName, row, reason, ...(column === undefined ? {} : { column }) });
  };
  const failed = (stats: Record<string, number> = {}): ItemsImportResult => ({
    document,
    report: {
      type: 'items',
      ok: false,
      issues: issues.issues,
      totalIssues: issues.total,
      truncated: issues.total > issues.issues.length,
      stats,
      durationMs: Date.now() - started,
    },
  });

  const { index, dimension } = standardDimension(document, dimensionId);
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') {
    lines.pop();
  }
  const first = lines[0];
  if (first === undefined || first.trim() === '') {
    issue(0, 'the file is empty: a header row `code,name,<attribute codes>` is required');
    return failed();
  }
  let header: string[];
  try {
    header = parseCsvLine(first.replace(/^\uFEFF/, '')).map((name) => name.trim());
  } catch (error) {
    issue(1, `the header is not valid CSV: ${(error as Error).message}`);
    return failed();
  }
  if (header[0] !== REQUIRED[0] || header[1] !== REQUIRED[1]) {
    issue(1, 'the header must start with `code,name`');
    return failed();
  }
  const attributeCodes = header.slice(2);
  const seenHeaders = new Set<string>();
  attributeCodes.forEach((code) => {
    if (code === '') {
      issue(1, 'a column has no header');
    } else if (code === MAIN_ITEM_ATTRIBUTE_CODE || code === 'code' || code === 'name') {
      issue(1, `${code} cannot be an attribute column`, code);
    } else if (seenHeaders.has(code)) {
      issue(1, `column ${code} appears twice`, code);
    }
    seenHeaders.add(code);
  });
  if (issues.total > 0) {
    return failed();
  }

  // Working copies: attributes by code (existing and new), and the main items by code.
  let work = document;
  const attributes: WorkingAttribute[] = [];
  const byCode = new Map<string, WorkingAttribute>();
  const added: DocumentAttribute[] = [];
  for (const code of attributeCodes) {
    const existing = dimension.attributes.find((candidate) => candidate.code === code);
    let working: WorkingAttribute;
    if (existing !== undefined) {
      working = {
        attribute: {
          ...existing,
          values: {
            ids: [...existing.values.ids],
            codes: [...existing.values.codes],
            descriptions: [...existing.values.descriptions],
            sortOrders: [...existing.values.sortOrders],
          },
        },
        created: false,
      };
    } else {
      const withAttribute = allocateAttributeIds(work, 'attribute', 1);
      const withValue = allocateAttributeIds(withAttribute.document, 'value', 1);
      work = withValue.document;
      working = {
        attribute: {
          id: withAttribute.ids[0] as string,
          code,
          name: code,
          values: {
            ids: [withValue.ids[0] as string],
            codes: [BLANK_VALUE_CODE],
            descriptions: [BLANK_VALUE_CODE],
            sortOrders: [0],
          },
        },
        created: true,
      };
      added.push(working.attribute);
    }
    attributes.push(working);
    byCode.set(code, working);
  }
  if (dimension.attributes.length + added.length > MAX_ATTRIBUTES_PER_DIMENSION) {
    issue(
      1,
      `the file would give dimension ${dimension.code} more than ${String(MAX_ATTRIBUTES_PER_DIMENSION)} attributes`,
    );
    return failed();
  }

  const { mainItems } = dimension;
  const rowOfCode = new Map(mainItems.codes.map((code, row) => [code, row]));
  const names = [...mainItems.names];
  const items = {
    ids: [...mainItems.ids],
    codes: [...mainItems.codes],
    sortOrders: [...mainItems.sortOrders],
  };
  const valueIndex: Record<string, number[]> = {};
  for (const attribute of dimension.attributes) {
    valueIndex[attribute.id] = Array.from(mainItems.valueIndex[attribute.id] as Int32Array);
  }
  for (const attribute of added) {
    valueIndex[attribute.id] = items.ids.map(() => 0);
  }
  const blank = (attribute: DocumentAttribute): number =>
    attribute.values.codes.indexOf(BLANK_VALUE_CODE);
  let nextSort = Math.max(-1, ...items.sortOrders) + 1;
  const stats = {
    itemsCreated: 0,
    itemsUpdated: 0,
    attributesCreated: added.length,
    valuesCreated: 0,
    rows: 0,
  };
  const seenInFile = new Set<string>();
  let counterDocument = work;

  for (let line = 1; line < lines.length; line += 1) {
    const text = lines[line] as string;
    if (text.trim() === '') {
      continue;
    }
    const row = line + 1;
    stats.rows += 1;
    let fields: string[];
    try {
      fields = parseCsvLine(text);
    } catch (error) {
      issue(row, `not valid CSV: ${(error as Error).message}`);
      continue;
    }
    if (fields.length !== header.length) {
      issue(row, `expected ${String(header.length)} columns, found ${String(fields.length)}`);
      continue;
    }
    const code = (fields[0] as string).trim();
    const name = (fields[1] as string).trim();
    if (code === '') {
      issue(row, 'the code is empty', 'code');
      continue;
    }
    if (name === '') {
      issue(row, `main item ${code} has no name`, 'name');
      continue;
    }
    if (seenInFile.has(code)) {
      issue(row, `duplicate code ${code}: it already appears in this file`, 'code');
      continue;
    }
    seenInFile.add(code);
    const known = rowOfCode.get(code);
    let target: number;
    let rowChanged = false;
    if (known === undefined) {
      const allocated = allocateAttributeIds(counterDocument, 'member', 1);
      counterDocument = allocated.document;
      target = items.ids.length;
      items.ids.push(allocated.ids[0] as string);
      items.codes.push(code);
      items.sortOrders.push(nextSort);
      nextSort += 1;
      names.push(name);
      rowOfCode.set(code, target);
      for (const attribute of [...dimension.attributes, ...added]) {
        valueIndex[attribute.id]?.push(blank(attributeFor(attribute.id, attributes, dimension)));
      }
      stats.itemsCreated += 1;
    } else {
      target = known;
      if (names[target] !== name) {
        names[target] = name;
        rowChanged = true;
      }
    }
    attributeCodes.forEach((attributeCode, at) => {
      const working = byCode.get(attributeCode) as WorkingAttribute;
      const cell = (fields[at + 2] as string).trim();
      const valueCode = cell === '' ? BLANK_VALUE_CODE : cell;
      const list = working.attribute.values;
      let position = list.codes.indexOf(valueCode);
      if (position < 0) {
        const allocated = allocateAttributeIds(counterDocument, 'value', 1);
        counterDocument = allocated.document;
        position = list.ids.length;
        list.ids.push(allocated.ids[0] as string);
        list.codes.push(valueCode);
        list.descriptions.push(valueCode);
        list.sortOrders.push(Math.max(-1, ...list.sortOrders) + 1);
        stats.valuesCreated += 1;
      }
      const column = valueIndex[working.attribute.id] as number[];
      if (known !== undefined && column[target] !== position) {
        rowChanged = true;
      }
      column[target] = position;
    });
    if (rowChanged) {
      stats.itemsUpdated += 1;
    }
  }
  if (issues.total > 0) {
    return failed(stats);
  }
  if (stats.itemsCreated === 0 && stats.itemsUpdated === 0 && added.length === 0) {
    return { document, report: successReport(stats, started, issues.issues) };
  }

  // Put the working lists back: changed lists replace the dimension's, new attributes follow.
  const changedLists = new Map(attributes.map(({ attribute }) => [attribute.id, attribute]));
  const next: StandardAttributeDimension = {
    ...dimension,
    attributes: [
      ...dimension.attributes.map((attribute) => changedLists.get(attribute.id) ?? attribute),
      ...added,
    ],
    mainItems: {
      ids: items.ids,
      codes: items.codes,
      names,
      sortOrders: items.sortOrders,
      valueIndex: Object.fromEntries(
        Object.entries(valueIndex).map(([id, column]) => [id, Int32Array.from(column)]),
      ),
    },
  };
  const merged: AttributeModelDocument = {
    ...counterDocument,
    dimensions: document.dimensions.map((existing, at) => (at === index ? next : existing)),
  };
  return { document: merged, report: successReport(stats, started, issues.issues) };
}

function attributeFor(
  attributeId: string,
  attributes: readonly WorkingAttribute[],
  dimension: StandardAttributeDimension,
): DocumentAttribute {
  return (
    attributes.find((entry) => entry.attribute.id === attributeId)?.attribute ??
    (dimension.attributes.find((attribute) => attribute.id === attributeId) as DocumentAttribute)
  );
}

function successReport(
  stats: Record<string, number>,
  started: number,
  issues: readonly ImportIssue[],
): ImportReport {
  return {
    type: 'items',
    ok: true,
    issues,
    totalIssues: 0,
    truncated: false,
    stats,
    durationMs: Date.now() - started,
  };
}

/** A main items file for a dimension: the file `importMainItems` reads back unchanged. */
export function exportMainItems(document: AttributeModelDocument, dimensionId: string): string {
  const { dimension } = standardDimension(document, dimensionId);
  const lines = [csvRow(['code', 'name', ...dimension.attributes.map((a) => a.code)])];
  const order = dimension.mainItems.ids
    .map((_, row) => row)
    .sort(
      (a, b) =>
        (dimension.mainItems.sortOrders[a] as number) -
        (dimension.mainItems.sortOrders[b] as number),
    );
  for (const row of order) {
    lines.push(
      csvRow([
        dimension.mainItems.codes[row],
        dimension.mainItems.names[row],
        ...dimension.attributes.map((attribute) => {
          const position = (dimension.mainItems.valueIndex[attribute.id] as Int32Array)[
            row
          ] as number;
          const code = attribute.values.codes[position] as string;
          return code === BLANK_VALUE_CODE ? '' : code;
        }),
      ]),
    );
  }
  return `${lines.join('\n')}\n`;
}
