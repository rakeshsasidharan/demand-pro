import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateTimeMembers } from '@demandpro/calendar';
import type { MeasureDefinition, TimeConfiguration } from '@demandpro/domain';
import { BLANK_VALUE_CODE, type AttributeWorksheet } from '@demandpro/domain';
import { parseCsvLine } from '../import/csv';
import {
  ATTRIBUTE_ID_KINDS,
  ATTRIBUTE_MODEL_FORMAT,
  type AnyModelDocument,
  type AttributeIdKind,
  type AttributeModelDocument,
  type AttributeNextId,
  type DocumentAttribute,
  type StandardAttributeDimension,
  type TimeAttributeDimension,
} from '../model_document/attribute_document';
import type { DocumentCube } from '../model_document/document';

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
 * The counters a new document starts from: 1 for every kind, or those of the document it
 * replaces in either format (a tree document has no attribute or value counters), so that none
 * of the old document's ids is reused.
 */
function firstIds(previous: AnyModelDocument | undefined): AttributeNextId {
  const earlier = (previous?.nextId ?? {}) as Partial<Record<AttributeIdKind, number>>;
  return Object.fromEntries(
    ATTRIBUTE_ID_KINDS.map((kind) => [kind, Math.max(1, earlier[kind] ?? 1)]),
  ) as AttributeNextId;
}

/** The time dimension of a configuration: its periods as columns, years without a parent. */
function timeDimension(
  take: (kind: AttributeIdKind) => string,
  configuration: TimeConfiguration,
): TimeAttributeDimension {
  const id = take('dimension');
  const members: TimeAttributeDimension['members'] = {
    ids: [],
    codes: [],
    names: [],
    parentIds: [],
    levels: [],
    sortOrders: [],
    startDates: [],
    endDates: [],
    statuses: [],
  };
  const idOfPeriod = new Map<string, string>();
  const ordered = generateTimeMembers(configuration).sort(
    (a, b) => a.levelIndex - b.levelIndex || a.sortOrder - b.sortOrder,
  );
  for (const period of ordered) {
    const memberId = take('member');
    idOfPeriod.set(period.id, memberId);
    members.ids.push(memberId);
    members.codes.push(period.code);
    members.names.push(period.name);
    members.parentIds.push(
      period.parentId === undefined ? null : (idOfPeriod.get(period.parentId) as string),
    );
    members.levels.push(period.level);
    members.sortOrders.push(period.sortOrder);
    members.startDates.push(period.startDate);
    members.endDates.push(period.endDate);
    members.statuses.push(period.status);
  }
  return { id, code: 'TIME', name: 'Time', kind: 'time', members };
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
 * The model document of a datagen fixture in the attribute format: the time dimension and
 * configuration, the standard dimensions with the main item named by `dimensions.csv` and the
 * attributes of `attributes.csv` (each list holding `-` alone), the scenarios, the cubes (no
 * intersections) and the measures, all without main items. The `items` import then fills the
 * dimensions from their main items files, and the intersections and values follow. The
 * document carries a worksheet over the first cube: each of its dimensions' grouping
 * attributes, top to bottom, and then its main item.
 *
 * `previous` is the document this one replaces, in either format: every counter of the new
 * document follows on from the old one's, so none of its ids is reused.
 */
export function attributeDocumentFromCsv(
  directory: string,
  previous?: AnyModelDocument,
): AttributeModelDocument {
  const nextId = firstIds(previous);
  const take = (kind: AttributeIdKind): string => {
    const id = nextId[kind];
    nextId[kind] += 1;
    return String(id);
  };
  const [timeRow] = rows(directory, 'time_configuration.csv');
  const configuration: TimeConfiguration = {
    type: timeRow?.['type'] as TimeConfiguration['type'],
    weekStartDay: Number(timeRow?.['week_start_day']) as 1 | 7,
    horizonStartYear: Number(timeRow?.['horizon_start_year']),
    horizonEndYear: Number(timeRow?.['horizon_end_year']),
    ...(timeRow?.['closed_through'] === '' ? {} : { closedThrough: timeRow?.['closed_through'] }),
  } as TimeConfiguration;
  const time = timeDimension(take, configuration);

  const mainItemNames = new Map(
    rows(directory, 'dimensions.csv').map((row) => [row['code'] as string, row['main_item'] ?? '']),
  );
  const standard: StandardAttributeDimension[] = rows(directory, 'dimensions.csv').map((row) => ({
    id: take('dimension'),
    code: row['code'] as string,
    name: row['name'] as string,
    kind: 'standard' as const,
    mainItem: {
      attributeId: take('attribute'),
      name: mainItemNames.get(row['code'] as string) || (row['name'] as string),
    },
    attributes: [],
    mainItems: { ids: [], codes: [], names: [], sortOrders: [], valueIndex: {} },
  }));
  const cubes: DocumentCube[] = rows(directory, 'cubes.csv').map((row) => {
    const codes = (row['dimension_codes'] as string).split('|');
    return {
      id: take('cube'),
      code: row['code'] as string,
      name: row['name'] as string,
      dimensionIds: codes.map(
        (code) => standard.find((dimension) => dimension.code === code)?.id as string,
      ),
      intersections: { ids: [], members: codes.map(() => []) },
    };
  });
  const measures: AttributeModelDocument['measures'] = rows(directory, 'measures.csv').map(
    (row) => ({
      id: take('measure'),
      code: row['code'] as string,
      name: row['name'] as string,
      cubeId: cubes.find((cube) => cube.code === row['cube_code'])?.id as string,
      displayOrder: Number(row['display_order']),
      aggregation: withDimensionIds(
        JSON.parse(row['aggregation'] as string) as MeasureDefinition['aggregation'],
        [...standard, time],
      ),
      editable: row['editable'] === 'true',
      spreadFallback: row['spread_fallback'] as MeasureDefinition['spreadFallback'],
      ...(row['validation'] === ''
        ? {}
        : {
            validation: JSON.parse(row['validation'] as string) as MeasureDefinition['validation'],
          }),
      numberFormat: JSON.parse(row['number_format'] as string) as MeasureDefinition['numberFormat'],
    }),
  );
  const scenarios = rows(directory, 'scenarios.csv').map((row) => ({
    id: take('scenario'),
    code: row['code'] as string,
    name: row['name'] as string,
    isDefault: row['is_default'] === 'true',
    status: 'active' as const,
  }));

  const attributeRows = rows(directory, 'attributes.csv');
  const grouping = new Map<string, string[]>();
  for (const dimension of standard) {
    for (const row of attributeRows.filter((r) => r['dimension_code'] === dimension.code)) {
      const attribute: DocumentAttribute = {
        id: take('attribute'),
        code: row['code'] as string,
        name: row['name'] as string,
        values: {
          ids: [take('value')],
          codes: [BLANK_VALUE_CODE],
          descriptions: [BLANK_VALUE_CODE],
          sortOrders: [0],
        },
      };
      dimension.attributes.push(attribute);
      dimension.mainItems.valueIndex[attribute.id] = new Int32Array(0);
      if (row['worksheet_row'] === 'true') {
        grouping.set(dimension.id, [...(grouping.get(dimension.id) ?? []), attribute.id]);
      }
    }
  }

  const worksheets: AttributeWorksheet[] = [];
  const first = cubes[0];
  if (first !== undefined) {
    const weeks = time.members.ids.filter((id) => !time.members.parentIds.includes(id));
    const worksheetRows = first.dimensionIds.flatMap((dimensionId) => {
      const dimension = standard.find((candidate) => candidate.id === dimensionId);
      return [
        ...(grouping.get(dimensionId) ?? []),
        ...(dimension === undefined ? [] : [dimension.mainItem.attributeId]),
      ].map((attributeId) => ({ dimensionId, attributeId }));
    });
    worksheets.push({
      id: take('worksheet'),
      name: SEED_WORKSHEET,
      rows: worksheetRows,
      measureIds: measures
        .filter((measure) => measure.cubeId === first.id)
        .sort((a, b) => a.displayOrder - b.displayOrder)
        .map((measure) => measure.id),
      horizon: {
        startPeriodId: weeks[0] as string,
        endPeriodId: weeks[weeks.length - 1] as string,
      },
      defaultView: { rowDepth: Math.min(1, worksheetRows.length), timeDepth: 2 },
      hideNonDimensionedMeasures: false,
    });
  }
  return {
    format: ATTRIBUTE_MODEL_FORMAT,
    modelVersion: 1,
    nextId,
    time: configuration,
    dimensions: [...standard, time],
    cubes,
    measures,
    worksheets,
    scenarios,
    // A new model has no audit rows before it, so it has no former non-leaf members to resolve.
    legacyScopes: [],
  };
}
