import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MeasureDefinition, TimeConfiguration } from '@demandpro/domain';
import { BLANK_VALUE_CODE, type AttributeWorksheet } from '@demandpro/domain';
import { parseCsvLine } from '../import/csv';
import {
  allocateAttributeIds,
  isAttributeDocument,
  type AnyModelDocument,
  type AttributeModelDocument,
  type DocumentAttribute,
  type StandardAttributeDimension,
} from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import type { DocumentCube, ModelDocument } from '../model_document/document';
import { Counters, emptyColumns, timeDimension } from '../model_document/test_support';

function rows(directory: string, file: string): Array<Record<string, string>> {
  const [header, ...lines] = readFileSync(join(directory, file), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
  const columns = parseCsvLine(header ?? '');
  return lines.map((line) => {
    const fields = parseCsvLine(line);
    return Object.fromEntries(columns.map((column, index) => [column, fields[index] ?? '']));
  });
}

/**
 * What `loadFixtureModel` creates for the SQL based tests, as a model document: the time
 * dimension and configuration, the standard dimensions (a root, no levels, no members), the
 * scenarios, the cubes (no intersections) and the measures. The files of the fixture then
 * import levels, members, intersections and values into it. `firstIds` starts every id after an
 * earlier document's (its `nextId`), so a document that replaces it reuses none of its ids.
 */
export function modelDocumentFromCsv(
  directory: string,
  firstIds?: ModelDocument['nextId'],
): ModelDocument {
  const counters = new Counters(firstIds);
  const [time] = rows(directory, 'time_configuration.csv');
  const configuration: TimeConfiguration = {
    type: time?.['type'] as TimeConfiguration['type'],
    weekStartDay: Number(time?.['week_start_day']) as 1 | 7,
    horizonStartYear: Number(time?.['horizon_start_year']),
    horizonEndYear: Number(time?.['horizon_end_year']),
    ...(time?.['closed_through'] === '' ? {} : { closedThrough: time?.['closed_through'] }),
  } as TimeConfiguration;
  const timeMembers = timeDimension(counters, 0, configuration);
  const dimensions = rows(directory, 'dimensions.csv').map((row) => {
    const members = emptyColumns(false);
    members.ids.push(counters.take('member'));
    members.codes.push('ALL');
    members.names.push('All');
    members.parentIds.push(null);
    members.levelIds.push(null);
    members.sortOrders.push(0);
    return {
      id: counters.take('dimension'),
      code: row['code'] as string,
      name: row['name'] as string,
      kind: 'standard' as const,
      levels: [],
      members,
    };
  });
  const cubes: DocumentCube[] = rows(directory, 'cubes.csv').map((row) => ({
    id: counters.take('cube'),
    code: row['code'] as string,
    name: row['name'] as string,
    dimensionIds: (row['dimension_codes'] as string)
      .split('|')
      .map((code) => dimensions.find((dimension) => dimension.code === code)?.id as string),
    intersections: {
      ids: [],
      members: (row['dimension_codes'] as string).split('|').map(() => []),
    },
  }));
  const measures: MeasureDefinition[] = rows(directory, 'measures.csv').map((row) => ({
    id: counters.take('measure'),
    code: row['code'] as string,
    name: row['name'] as string,
    cubeId: cubes.find((cube) => cube.code === row['cube_code'])?.id as string,
    displayOrder: Number(row['display_order']),
    aggregation: withDimensionIds(
      JSON.parse(row['aggregation'] as string) as MeasureDefinition['aggregation'],
      [...dimensions, timeMembers],
    ),
    editable: row['editable'] === 'true',
    spreadFallback: row['spread_fallback'] as MeasureDefinition['spreadFallback'],
    ...(row['validation'] === ''
      ? {}
      : { validation: JSON.parse(row['validation'] as string) as MeasureDefinition['validation'] }),
    numberFormat: JSON.parse(row['number_format'] as string) as MeasureDefinition['numberFormat'],
  }));
  const scenarios = rows(directory, 'scenarios.csv').map((row) => ({
    id: counters.take('scenario'),
    code: row['code'] as string,
    name: row['name'] as string,
    isDefault: row['is_default'] === 'true',
    status: 'active' as const,
  }));
  const document: ModelDocument = {
    format: 1,
    modelVersion: 1,
    nextId: counters.snapshot(),
    time: configuration,
    dimensions: [...dimensions, timeMembers],
    cubes,
    measures,
    worksheets: [],
    scenarios,
  };
  document.nextId = counters.snapshot();
  return document;
}

/** The fixture names dimensions by code in its aggregation rules; the document uses their ids. */
function withDimensionIds(
  aggregation: MeasureDefinition['aggregation'],
  dimensions: ReadonlyArray<{ id: string; code: string }>,
): MeasureDefinition['aggregation'] {
  const overrides = (aggregation as { overrides?: Array<{ dimensionId: string }> }).overrides;
  if (overrides === undefined) {
    return aggregation;
  }
  return {
    ...aggregation,
    overrides: overrides.map((override) => ({
      ...override,
      dimensionId:
        dimensions.find((d) => d.code === override.dimensionId)?.id ?? override.dimensionId,
    })),
  } as MeasureDefinition['aggregation'];
}

const SEED_WORKSHEET = 'Demand review';

/**
 * The model document of a datagen fixture in the attribute format: what `modelDocumentFromCsv`
 * describes, with each standard dimension's main item named by `dimensions.csv` and its
 * attributes from `attributes.csv`, all still without main items. The `items` import then fills
 * the dimensions from their main items files, and the intersections and values follow. The
 * document carries a worksheet over the first cube: each of its dimensions' grouping attributes,
 * top to bottom, and then its main item.
 *
 * `previous` is the document this one replaces, in either format: every counter of the new
 * document follows on from the old one's, so none of its ids is reused.
 */
export function attributeDocumentFromCsv(
  directory: string,
  previous?: AnyModelDocument,
): AttributeModelDocument {
  // The attribute format has the counters of the tree format except `level`, which starts at 1.
  const tree = modelDocumentFromCsv(directory, previous?.nextId as ModelDocument['nextId']);
  let document = convertToAttributes(tree).document;
  if (previous !== undefined && isAttributeDocument(previous)) {
    document = {
      ...document,
      nextId: Object.fromEntries(
        Object.entries(document.nextId).map(([kind, next]) => [
          kind,
          Math.max(next, previous.nextId[kind as keyof typeof previous.nextId]),
        ]),
      ) as AttributeModelDocument['nextId'],
    };
  }
  const mainItemNames = new Map(
    rows(directory, 'dimensions.csv').map((row) => [row['code'] as string, row['main_item'] ?? '']),
  );
  const attributeRows = rows(directory, 'attributes.csv');
  const grouping = new Map<string, string[]>();
  const dimensions = document.dimensions.map((dimension) => {
    if (dimension.kind === 'time') {
      return dimension;
    }
    const attributes: DocumentAttribute[] = [];
    for (const row of attributeRows.filter((r) => r['dimension_code'] === dimension.code)) {
      const attribute = allocateAttributeIds(document, 'attribute', 1);
      const value = allocateAttributeIds(attribute.document, 'value', 1);
      document = value.document;
      attributes.push({
        id: attribute.ids[0] as string,
        code: row['code'] as string,
        name: row['name'] as string,
        values: {
          ids: [value.ids[0] as string],
          codes: [BLANK_VALUE_CODE],
          descriptions: [BLANK_VALUE_CODE],
          sortOrders: [0],
        },
      });
      if (row['worksheet_row'] === 'true') {
        grouping.set(dimension.id, [
          ...(grouping.get(dimension.id) ?? []),
          attribute.ids[0] as string,
        ]);
      }
    }
    const standard: StandardAttributeDimension = {
      ...dimension,
      mainItem: {
        ...dimension.mainItem,
        name: mainItemNames.get(dimension.code) || dimension.mainItem.name,
      },
      attributes,
      mainItems: {
        ...dimension.mainItems,
        valueIndex: Object.fromEntries(
          attributes.map((attribute) => [attribute.id, new Int32Array(0)]),
        ),
      },
    };
    return standard;
  });
  // A new model has no audit rows before it, so the former roots need no legacy scope.
  document = { ...document, dimensions, legacyScopes: [] };

  const first = document.cubes[0];
  const time = dimensions.find((dimension) => dimension.kind === 'time');
  if (first === undefined || time === undefined) {
    return document;
  }
  const weeks = time.members.ids.filter((id) => !time.members.parentIds.includes(id));
  const worksheetRows = first.dimensionIds.flatMap((dimensionId) => {
    const dimension = dimensions.find(
      (candidate): candidate is StandardAttributeDimension =>
        candidate.kind === 'standard' && candidate.id === dimensionId,
    );
    return [
      ...(grouping.get(dimensionId) ?? []),
      ...(dimension === undefined ? [] : [dimension.mainItem.attributeId]),
    ].map((attributeId) => ({ dimensionId, attributeId }));
  });
  const allocated = allocateAttributeIds(document, 'worksheet', 1);
  const worksheet: AttributeWorksheet = {
    id: allocated.ids[0] as string,
    name: SEED_WORKSHEET,
    rows: worksheetRows,
    measureIds: document.measures
      .filter((measure) => measure.cubeId === first.id)
      .sort((a, b) => a.displayOrder - b.displayOrder)
      .map((measure) => measure.id),
    horizon: {
      startPeriodId: weeks[0] as string,
      endPeriodId: weeks[weeks.length - 1] as string,
    },
    defaultView: { rowDepth: Math.min(1, worksheetRows.length), timeDepth: 2 },
    hideNonDimensionedMeasures: false,
  };
  return { ...allocated.document, worksheets: [worksheet] };
}
