import type { DimensionIndex } from '@demandpro/hierarchy';
import type { LoadedCube } from '../cube';
import { CellRequestError } from './errors';
import type { QueryContext, QueryMeasure } from './query_context';

/** The number of leading weeks that are closed (D13: closed weeks always form a prefix). */
export function closedPrefix(time: DimensionIndex, closedWeekIds: ReadonlySet<string>): number {
  const weekIdAt: string[] = [];
  for (let member = 0; member < time.size; member++) {
    if (time.isLeaf[member] === 1) {
      weekIdAt[time.leafLo[member] as number] = time.ids[member] as string;
    }
  }
  let count = 0;
  while (count < weekIdAt.length && closedWeekIds.has(weekIdAt[count] as string)) {
    count += 1;
  }
  return count;
}

/** One member index per cube dimension: the row member, else the slicer, else the root "All". */
export function tupleFor(
  loaded: LoadedCube,
  rowMembers: Readonly<Record<string, string>>,
  slicers: Readonly<Record<string, string>>,
): number[] {
  return loaded.structure.dimensionIds.map((dimensionId, d) => {
    const index = loaded.structure.dimensions[d] as DimensionIndex;
    const memberId = rowMembers[dimensionId] ?? slicers[dimensionId];
    if (memberId === undefined) {
      return index.roots[0] as number;
    }
    const member = index.idToIndex.get(memberId);
    if (member === undefined) {
      throw new CellRequestError(
        400,
        'validation_error',
        `Member "${memberId}" does not belong to dimension "${dimensionId}"`,
      );
    }
    return member;
  });
}

/** `editableLevels` resolved from level ids to the level indexes the cube uses. */
export function allowedLevelsOf(
  measure: QueryMeasure,
  context: QueryContext,
): Record<string, ReadonlySet<number>> | undefined {
  if (measure.editableLevels === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(measure.editableLevels).map(([dimensionId, levelIds]) => [
      dimensionId,
      new Set(
        levelIds
          .map((id) => context.levelIndexById.get(id))
          .filter((level): level is number => level !== undefined),
      ),
    ]),
  );
}

const weekIdCache = new WeakMap<LoadedCube, string[]>();

/** The period (week member) id of every week index of a cube. */
export function weekIds(loaded: LoadedCube): string[] {
  let ids = weekIdCache.get(loaded);
  if (ids === undefined) {
    ids = [];
    const { time } = loaded.structure;
    for (let member = 0; member < time.size; member += 1) {
      if (time.isLeaf[member] === 1) {
        ids[time.leafLo[member] as number] = time.ids[member] as string;
      }
    }
    weekIdCache.set(loaded, ids);
  }
  return ids;
}

/** The audit scope of an edit: the member of every cube dimension plus the period. */
export function auditScope(
  loaded: LoadedCube,
  tuple: readonly number[],
  periodId: string,
): Record<string, unknown> {
  const members: Record<string, string> = {};
  loaded.structure.dimensionIds.forEach((dimensionId, d) => {
    const index = loaded.structure.dimensions[d];
    members[dimensionId] = index?.ids[tuple[d] as number] as string;
  });
  return { members, periodId };
}
