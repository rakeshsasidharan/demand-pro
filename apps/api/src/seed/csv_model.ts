import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MeasureDefinition, TimeConfiguration } from '@demandpro/domain';
import { parseCsvLine } from '../import/csv';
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
