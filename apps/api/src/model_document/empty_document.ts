import type { TimeConfiguration } from '@demandpro/domain';
import { ID_KINDS, type IdKind, type ModelDocument } from './document';
import { indexModel, type LoadedModel } from './loaded_model';

/** The levels of the time dimension, top to leaf (see `TIME_DIMENSION_LEVELS`). */
const TIME_LEVEL_NAMES = ['Year', 'Quarter', 'Month', 'Week'] as const;

/**
 * The time configuration of an environment nobody has configured yet. It has no periods, so the
 * first `updateTimeConfiguration` replaces it whatever horizon it names.
 */
const UNCONFIGURED_TIME: TimeConfiguration = {
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2026,
  horizonEndYear: 2026,
};

/**
 * The model of an environment whose `MODEL/HEAD` names no document (design §19.3: the test model
 * is recreated by hand through the admin pages). It has no dimensions to plan on, cubes, measures,
 * worksheets or scenarios, only the time dimension every model has, with its root and four levels
 * and no periods. `modelVersion` is the head's version, so the first change is version + 1.
 */
export function emptyModelDocument(modelVersion: number): ModelDocument {
  const next = Object.fromEntries(ID_KINDS.map((kind) => [kind, 1])) as Record<IdKind, number>;
  const take = (kind: IdKind): string => {
    const id = next[kind];
    next[kind] += 1;
    return String(id);
  };
  const levels = TIME_LEVEL_NAMES.map((name, depth) => ({ id: take('level'), name, depth }));
  const dimensionId = take('dimension');
  const rootId = take('member');
  return {
    format: 1,
    modelVersion,
    nextId: next,
    time: { ...UNCONFIGURED_TIME },
    dimensions: [
      {
        id: dimensionId,
        code: 'TIME',
        name: 'Time',
        kind: 'time',
        levels,
        members: {
          ids: [rootId],
          codes: ['ALL'],
          names: ['All'],
          parentIds: [null],
          levelIds: [null],
          sortOrders: [0],
          attributes: {},
          startDates: [null],
          endDates: [null],
          statuses: [null],
        },
      },
    ],
    cubes: [],
    measures: [],
    worksheets: [],
    scenarios: [],
  };
}

/** {@link emptyModelDocument}, indexed. Not cached: it is cheap and the head's version moves on. */
export function emptyLoadedModel(modelVersion: number): LoadedModel {
  return indexModel(emptyModelDocument(modelVersion));
}
