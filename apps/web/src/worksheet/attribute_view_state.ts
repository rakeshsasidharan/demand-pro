import type { AttributeWorksheet } from '@demandpro/domain';
import {
  TIME_AXIS_ID,
  createExpansion,
  createRowExpansion,
  deserializeExpansion,
  serializeExpansion,
  type AttributeRowFilter,
  type AxisExpansion,
  type RowExpansion,
  type RowSort,
} from '@demandpro/hierarchy';
import { z } from 'zod';

/**
 * What the user chose to see in a worksheet whose rows are grouped by attributes, and what is
 * restored after a reload (tech spec D8, §10.1). Slicers are gone (D28): a dimension that is
 * not on the rows totals over all of its main items.
 */
export interface AttributeViewState {
  /** Undefined until a scenario is picked; the page falls back to the default scenario. */
  readonly scenarioId: string | undefined;
  /** One row depth for the whole row axis and overrides keyed by row path (§9.2). */
  readonly rowExpansion: RowExpansion;
  /** Expansion of the time axis (a single dimension, `TIME_AXIS_ID`). */
  readonly timeExpansion: AxisExpansion;
  /** Undefined when no row filter is set, so an unfiltered view keeps one identity. */
  readonly filter: AttributeRowFilter | undefined;
  readonly sort: RowSort;
  /** D11: show a total column after the children of each expanded period. */
  readonly showTotals: boolean;
}

export function defaultAttributeViewState(
  view: AttributeWorksheet['defaultView'],
  /** Time levels above the first visible one (the synthetic root); depths count from the root. */
  firstVisibleTimeDepth = 0,
): AttributeViewState {
  return {
    scenarioId: undefined,
    rowExpansion: createRowExpansion(view.rowDepth),
    timeExpansion: createExpansion({ [TIME_AXIS_ID]: view.timeDepth + firstVisibleTimeDepth }),
    filter: undefined,
    sort: 'order',
    showTotals: false,
  };
}

const PersistedSchema = z.object({
  version: z.literal(2),
  scenarioId: z.string().min(1).optional(),
  rowExpansion: z.strictObject({
    globalDepth: z.number().int().nonnegative(),
    overrides: z.array(z.tuple([z.string(), z.enum(['expanded', 'collapsed'])])),
  }),
  timeExpansion: z.unknown(),
  filter: z
    .strictObject({
      text: z.string().optional(),
      values: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
  sort: z.enum(['order', 'label']),
  showTotals: z.boolean(),
});

const byKey = <T>([a]: [string, T], [b]: [string, T]): number => (a < b ? -1 : a > b ? 1 : 0);

/** JSON text for storage. Overrides and filter values are sorted, so equal states give equal text. */
export function serializeAttributeViewState(state: AttributeViewState): string {
  const values = state.filter?.values;
  return JSON.stringify({
    version: 2,
    ...(state.scenarioId === undefined ? {} : { scenarioId: state.scenarioId }),
    rowExpansion: {
      globalDepth: state.rowExpansion.globalDepth,
      overrides: [...state.rowExpansion.overrides].sort(byKey),
    },
    timeExpansion: serializeExpansion(state.timeExpansion),
    ...(state.filter === undefined
      ? {}
      : {
          filter: {
            ...(state.filter.text === undefined ? {} : { text: state.filter.text }),
            ...(values === undefined
              ? {}
              : {
                  values: Object.fromEntries(
                    [...values]
                      .map(([attributeId, ids]): [string, string[]] => [
                        attributeId,
                        [...ids].sort(),
                      ])
                      .sort(byKey),
                  ),
                }),
          },
        }),
    sort: state.sort,
    showTotals: state.showTotals,
  });
}

/**
 * Restores a saved state. Anything unreadable (not JSON, another version, wrong shape) gives the
 * defaults; a time expansion that is unreadable on its own falls back to its default alone. The
 * row depth is clamped to the worksheet's number of row attributes.
 */
export function parseAttributeViewState(
  text: string | null,
  defaults: AttributeViewState,
  rowCount: number,
): AttributeViewState {
  if (text === null) {
    return defaults;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return defaults;
  }
  const parsed = PersistedSchema.safeParse(raw);
  if (!parsed.success) {
    return defaults;
  }
  const saved = parsed.data;
  const values =
    saved.filter?.values === undefined
      ? undefined
      : new Map(Object.entries(saved.filter.values).map(([id, ids]) => [id, new Set(ids)]));
  const filter: AttributeRowFilter | undefined =
    saved.filter === undefined
      ? undefined
      : {
          ...(saved.filter.text === undefined ? {} : { text: saved.filter.text }),
          ...(values === undefined ? {} : { values }),
        };
  return {
    scenarioId: saved.scenarioId,
    rowExpansion: {
      globalDepth: Math.min(saved.rowExpansion.globalDepth, rowCount),
      overrides: new Map(saved.rowExpansion.overrides),
    },
    timeExpansion: deserializeExpansion(saved.timeExpansion) ?? defaults.timeExpansion,
    filter,
    sort: saved.sort,
    showTotals: saved.showTotals,
  };
}
