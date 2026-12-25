import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { CellMeta, CellQuery, CellQueryResult } from '@demandpro/domain';
import type { LoadedCube } from '../cube';
import { describeEditability } from '../spread';
import { allowedLevelsOf, closedPrefix, tupleFor } from './cell_scope';
import { CellRequestError } from './errors';
import type { QueryContext, QueryMeasure, QueryWorksheet } from './query_context';

export interface Versions {
  readonly model: number;
  readonly scenario: number;
}

/** Computes the answer of a validated query from the cubes of the measures it names. */
export function answerCellQuery(
  query: CellQuery,
  context: QueryContext,
  worksheet: Pick<QueryWorksheet, 'rowDimensionIds'>,
  measures: readonly QueryMeasure[],
  loadedByCube: ReadonlyMap<string, LoadedCube>,
  versions: Versions,
  registry?: AggregatorRegistry,
): CellQueryResult {
  const first = loadedByCube.values().next().value as LoadedCube | undefined;
  if (first === undefined) {
    return {
      versions,
      values: query.rows.map(() => []),
      meta: query.rows.map(() => []),
      lockedPeriods: [],
      cellFlags: query.rows.map(() => []),
    };
  }

  const time = first.structure.time;
  const periods = query.periodIds.map((id) => {
    const index = time.idToIndex.get(id);
    if (index === undefined) {
      throw new CellRequestError(400, 'validation_error', `Unknown period "${id}"`);
    }
    return index;
  });
  const closedWeeks = closedPrefix(time, context.closedWeekIds);
  const lockedPeriods = query.periodIds.filter((_, i) => {
    const period = periods[i] as number;
    const lo = time.leafLo[period] as number;
    const hi = time.leafHi[period] as number;
    return hi > lo && hi <= closedWeeks;
  });

  const values: Array<Array<Array<number | null>>> = [];
  const meta: CellMeta[][] = [];
  const cellFlags: number[][][] = [];
  for (const row of query.rows) {
    const rowValues: Array<Array<number | null>> = [];
    const rowMeta: CellMeta[] = [];
    const rowFlags: number[][] = [];
    for (const measure of measures) {
      const loaded = loadedByCube.get(measure.cubeId) as LoadedCube;
      const tuple = tupleFor(loaded, row.members, query.slicers);
      rowValues.push(periods.map((p) => loaded.cube.cell(measure.id, tuple, p)));
      rowFlags.push(
        periods.map(
          (p) =>
            loaded.cube.overrideFlags(measure.id, tuple, p) |
            loaded.cube.holdFlags(measure.id, tuple, p),
        ),
      );
      const cubeDimensions = new Set(loaded.structure.dimensionIds);
      const nonDimensioned = worksheet.rowDimensionIds.filter((id) => !cubeDimensions.has(id));
      const editability = describeEditability(
        loaded.cube,
        { measure, tuple, allowedLevels: allowedLevelsOf(measure, context) },
        registry === undefined ? {} : { registry: registry },
      );
      rowMeta.push({
        editable: editability.editable,
        ...(editability.editable ? {} : { reason: editability.reason }),
        ...(nonDimensioned.length > 0 ? { nonDimensioned } : {}),
      });
    }
    values.push(rowValues);
    meta.push(rowMeta);
    cellFlags.push(rowFlags);
  }
  return { versions, values, meta, lockedPeriods, cellFlags };
}

export function validateCellQuery(
  query: CellQuery,
  context: QueryContext,
  worksheet: {
    rowDimensionIds: readonly string[];
    slicerDimensionIds: readonly string[];
    measureIds: readonly string[];
  },
): void {
  for (const id of query.measureIds) {
    if (!context.measures.has(id) || !worksheet.measureIds.includes(id)) {
      throw new CellRequestError(
        400,
        'validation_error',
        `Measure "${id}" is not part of worksheet "${query.worksheetId}"`,
      );
    }
  }
  for (const id of Object.keys(query.slicers)) {
    if (!worksheet.slicerDimensionIds.includes(id)) {
      throw new CellRequestError(
        400,
        'validation_error',
        `Dimension "${id}" is not a slicer of worksheet "${query.worksheetId}"`,
      );
    }
  }
  query.rows.forEach((row, index) => {
    for (const id of Object.keys(row.members)) {
      if (!worksheet.rowDimensionIds.includes(id)) {
        throw new CellRequestError(
          400,
          'validation_error',
          `rows[${index}]: dimension "${id}" is not a row dimension of worksheet "${query.worksheetId}"`,
        );
      }
    }
  });
}
