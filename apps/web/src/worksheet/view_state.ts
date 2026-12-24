import { AttributeValueSchema } from '@demandpro/domain';
import {
  TIME_AXIS_ID,
  createExpansion,
  deserializeExpansion,
  serializeExpansion,
  type AxisExpansion,
  type MemberFilter,
  type MemberSort,
} from '@demandpro/hierarchy';
import { z } from 'zod';

/** What the user chose to see in a worksheet, and what is restored after a reload (tech spec D8). */
export interface WorksheetViewState {
  /** Undefined until a scenario is picked; the page falls back to the default scenario. */
  readonly scenarioId: string | undefined;
  /** Expansion of the nested row dimensions, keyed by path. */
  readonly rowExpansion: AxisExpansion;
  /** Expansion of the time axis (a single dimension, `TIME_AXIS_ID`). */
  readonly timeExpansion: AxisExpansion;
  /** Slicer dimension id → member id. */
  readonly slicers: Readonly<Record<string, string>>;
  readonly filters: Readonly<Record<string, MemberFilter>>;
  readonly sort: Readonly<Record<string, MemberSort>>;
  /** D11: show a total column after the children of each expanded period. */
  readonly showTotals: boolean;
}

/** The worksheet's own default view (`Worksheet.defaultView`). */
export interface DefaultView {
  readonly rowDepths: Readonly<Record<string, number>>;
  readonly timeDepth: number;
}

export function defaultViewState(
  view: DefaultView,
  /** Time levels above the first visible one (the synthetic root); depths count from the root. */
  firstVisibleTimeDepth = 0,
): WorksheetViewState {
  return {
    scenarioId: undefined,
    rowExpansion: createExpansion(view.rowDepths),
    timeExpansion: createExpansion({ [TIME_AXIS_ID]: view.timeDepth + firstVisibleTimeDepth }),
    slicers: {},
    filters: {},
    sort: {},
    showTotals: false,
  };
}

const MemberFilterSchema = z.strictObject({
  text: z.string().optional(),
  attributes: z.record(z.string(), AttributeValueSchema).optional(),
  memberIds: z.array(z.string()).optional(),
});

const MemberSortSchema = z.strictObject({
  by: z.union([z.enum(['name', 'code']), z.strictObject({ attribute: z.string().min(1) })]),
  direction: z.enum(['asc', 'desc']).optional(),
});

const PersistedSchema = z.object({
  version: z.literal(1),
  scenarioId: z.string().min(1).optional(),
  rowExpansion: z.unknown(),
  timeExpansion: z.unknown(),
  slicers: z.record(z.string(), z.string()),
  filters: z.record(z.string(), MemberFilterSchema),
  sort: z.record(z.string(), MemberSortSchema),
  showTotals: z.boolean(),
});

/** JSON text for storage. Expansion overrides are sorted, so equal states give equal text. */
export function serializeViewState(state: WorksheetViewState): string {
  return JSON.stringify({
    version: 1,
    ...(state.scenarioId === undefined ? {} : { scenarioId: state.scenarioId }),
    rowExpansion: serializeExpansion(state.rowExpansion),
    timeExpansion: serializeExpansion(state.timeExpansion),
    slicers: state.slicers,
    filters: state.filters,
    sort: state.sort,
    showTotals: state.showTotals,
  });
}

/**
 * Restores a saved state. Anything unreadable (not JSON, wrong version, wrong shape) gives the
 * defaults; an expansion that is unreadable on its own falls back to its default alone.
 */
export function parseViewState(
  text: string | null,
  defaults: WorksheetViewState,
): WorksheetViewState {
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
  return {
    scenarioId: saved.scenarioId,
    rowExpansion: deserializeExpansion(saved.rowExpansion) ?? defaults.rowExpansion,
    timeExpansion: deserializeExpansion(saved.timeExpansion) ?? defaults.timeExpansion,
    slicers: saved.slicers,
    filters: saved.filters,
    sort: saved.sort,
    showTotals: saved.showTotals,
  };
}
