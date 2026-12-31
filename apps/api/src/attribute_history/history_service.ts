import {
  canonicalPath,
  HISTORY_SCAN_LIMIT,
  type AttributeHistoryEntry,
  type AttributeHistoryQuery,
  type AttributeHistoryResult,
  type AttributeMeasure,
  type HistoryScopeStep,
  type HistoryShare,
  type PathStep,
} from '@demandpro/domain';
import { AttributeCubeStructure, InvalidPathError, type ResolvedStep } from '../attribute_cube';
import { CellRequestError } from '../cells/errors';
import type { AuditItem, AuditStore } from '../event_log/audit_projection';
import type { BlobStore } from '../event_log/log_store';
import {
  resolveLegacyScope,
  type AttributeModelDocument,
} from '../model_document/attribute_document';
import {
  ChangeSummaryFormatError,
  decodeChangeSummary,
  type ChangeSummary,
} from './change_summary';

/**
 * `GET /cells/history` on attribute dimensions (tech spec D30, §8.5). A row's history lists every
 * edit that changed a cell in its scope, on whatever grouping the edit was made, with the whole
 * edit and this row's share of it. Which cells a row holds is decided by **today's** attribute
 * values (D29), so a main item that moved from Altos to Dell takes its past edits with it.
 */

/** The attribute model a scenario reads, or undefined when the scenario does not exist. */
export interface AttributeModelSource {
  document(scenarioId: string): Promise<AttributeModelDocument | undefined>;
}

export interface ReasonNames {
  namesByCode(): Promise<ReadonlyMap<string, string>>;
}

export class AttributeHistoryError extends Error {
  public constructor(
    public readonly statusCode: 400,
    public readonly code: 'invalid_path',
    message: string,
  ) {
    super(message);
    this.name = 'AttributeHistoryError';
  }
}

/** The scope an attribute edit's audit row carries: the row path it was typed on and its period. */
interface PathScope {
  readonly path: readonly PathStep[];
  readonly periodId: string | null;
}

/** The scope of an audit row written before the conversion: tree members per dimension. */
interface MemberScope {
  readonly members: Readonly<Record<string, string>>;
  readonly periodId?: string | null;
}

/** Audit sort keys: `<at 13>#<version 12>#<index 5>` (`audit_projection.auditSortKey`). */
const CURSOR = /^\d{13}#\d{12}#\d{5}$/;

/** What the history needs of one cube, built once per model document. */
interface CubeView {
  readonly structure: AttributeCubeStructure;
  readonly steps: ReadonlyMap<
    string,
    { attributeName: string; labels: ReadonlyMap<string, string> }
  >;
  readonly periodNames: ReadonlyMap<string, string>;
}

/** Whether a measure adds up: its default rule and every override are `sum`. */
export function isSumMeasure(measure: Pick<AttributeMeasure, 'aggregation'>): boolean {
  return (
    measure.aggregation.default === 'sum' &&
    (measure.aggregation.overrides ?? []).every((override) => override.rule === 'sum')
  );
}

export class AttributeHistoryService {
  private readonly views = new WeakMap<AttributeModelDocument, Map<string, CubeView>>();

  public constructor(
    private readonly models: AttributeModelSource,
    private readonly audit: AuditStore,
    private readonly blobs: BlobStore,
    private readonly reasons: ReasonNames,
  ) {}

  public async history(query: AttributeHistoryQuery): Promise<AttributeHistoryResult> {
    const document = await this.models.document(query.scenarioId);
    if (document?.scenarios.some((scenario) => scenario.id === query.scenarioId) !== true) {
      throw new CellRequestError(404, 'not_found', `Scenario "${query.scenarioId}" does not exist`);
    }
    const measure = document.measures.find((candidate) => candidate.id === query.measureId);
    if (measure === undefined) {
      throw new CellRequestError(404, 'not_found', `Measure "${query.measureId}" does not exist`);
    }
    const view = this.viewOf(document, measure.cubeId);
    const { structure } = view;
    const weeks = structure.periodWeeks.get(query.periodId);
    if (weeks === undefined) {
      throw new CellRequestError(400, 'validation_error', `Unknown period "${query.periodId}"`);
    }
    if (query.cursor !== undefined && !CURSOR.test(query.cursor)) {
      throw new CellRequestError(400, 'validation_error', 'cursor is not a history cursor');
    }
    let resolved: ResolvedStep[];
    try {
      resolved = structure.resolvePath(query.path);
    } catch (error) {
      if (error instanceof InvalidPathError) {
        throw new AttributeHistoryError(400, 'invalid_path', error.message);
      }
      throw error;
    }
    const target: Target = {
      path: canonicalPath(query.path),
      resolved,
      periodId: query.periodId,
      weeks,
    };
    const sum = isSumMeasure(measure);
    const names = await this.reasons.namesByCode();

    const entries: AttributeHistoryEntry[] = [];
    let scanned = 0;
    let startAfter = query.cursor;
    let next: string | undefined;
    scan: while (scanned < HISTORY_SCAN_LIMIT) {
      const page = await this.audit.queryAudit(query.scenarioId, query.measureId, {
        limit: HISTORY_SCAN_LIMIT - scanned,
        ...(startAfter === undefined ? {} : { startAfter }),
      });
      const items = page.items.slice(0, HISTORY_SCAN_LIMIT - scanned);
      const summaries = await Promise.all(
        items.map((item) => this.summaryOf(item, view, target, document)),
      );
      for (let at = 0; at < items.length; at += 1) {
        const item = items[at] as AuditItem;
        scanned += 1;
        startAfter = item.sk;
        const entry = this.entryOf(item, summaries[at], view, target, document, sum, names);
        if (entry !== undefined) {
          entries.push(entry);
        }
        if (entries.length === query.limit) {
          if (at < items.length - 1 || page.next !== undefined) {
            next = item.sk;
          }
          break scan;
        }
      }
      if (page.next === undefined && items.length === page.items.length) {
        break;
      }
      if (scanned >= HISTORY_SCAN_LIMIT) {
        next = startAfter;
        break;
      }
      startAfter = page.next ?? startAfter;
    }
    return { entries, ...(next === undefined ? {} : { next }) };
  }

  private viewOf(document: AttributeModelDocument, cubeId: string): CubeView {
    let byCube = this.views.get(document);
    if (byCube === undefined) {
      byCube = new Map();
      this.views.set(document, byCube);
    }
    let view = byCube.get(cubeId);
    if (view === undefined) {
      view = buildView(document, cubeId);
      byCube.set(cubeId, view);
    }
    return view;
  }

  /**
   * The row's change summary, or undefined when it has none or the cheap test already rules it
   * out (no blob read for those). A summary that cannot be read is treated as missing: the row
   * then shows like one written before the conversion, with no share.
   */
  private async summaryOf(
    item: AuditItem,
    view: CubeView,
    target: Target,
    document: AttributeModelDocument,
  ): Promise<ChangeSummary | undefined> {
    if (item.changes === undefined && item.changesKey === undefined) {
      return undefined;
    }
    const scope = pathScopeOf(item);
    if (scope === undefined || !stableOverlap(scope, view.structure, target, document)) {
      return undefined;
    }
    const bytes =
      item.changes ?? (await this.blobs.get(item.changesKey as string)) ?? new Uint8Array(0);
    try {
      return decodeChangeSummary(bytes);
    } catch (error) {
      if (error instanceof ChangeSummaryFormatError) {
        return undefined;
      }
      throw error;
    }
  }

  private entryOf(
    item: AuditItem,
    summary: ChangeSummary | undefined,
    view: CubeView,
    target: Target,
    document: AttributeModelDocument,
    sum: boolean,
    names: ReadonlyMap<string, string>,
  ): AttributeHistoryEntry | undefined {
    const pathScope = pathScopeOf(item);
    let path: PathStep[];
    let periodId: string | null;
    let legacy = false;
    if (pathScope !== undefined) {
      path = canonicalPath(pathScope.path);
      periodId = pathScope.periodId;
    } else {
      const members = memberScopeOf(item);
      if (members === undefined) {
        return undefined;
      }
      path = canonicalPath(legacyPath(members, document));
      periodId = members.periodId ?? null;
      legacy = true;
    }
    let share: HistoryShare | undefined;
    if (summary !== undefined) {
      share = shareOf(summary, view.structure, target, sum);
      if (share === undefined) {
        return undefined;
      }
    } else if (!fullOverlap({ path, periodId }, view.structure, target)) {
      return undefined;
    }
    const { row } = item;
    return {
      at: new Date(item.at).toISOString(),
      user: item.user,
      method: row.method as AttributeHistoryEntry['method'],
      oldAggregate: row.oldAggregate,
      newAggregate: row.newAggregate,
      leafCount: row.leafCount,
      reasonCode: row.reasonCode,
      reasonName: row.reasonCode === null ? null : (names.get(row.reasonCode) ?? null),
      note: row.note,
      scope: {
        path: path.map((step) => namedStep(step, view)),
        periodId,
        periodName: periodId === null ? null : (view.periodNames.get(periodId) ?? null),
        ...(legacy ? { legacy: true } : {}),
      },
      sameCell: periodId === target.periodId && samePath(path, target.path),
      ...(share === undefined ? {} : { share }),
    };
  }
}

/** The cell a history is read for. */
interface Target {
  /** Canonical (sorted by attribute id). */
  readonly path: readonly PathStep[];
  /** The steps on the measure's cube; steps on other dimensions are ignored (D15). */
  readonly resolved: readonly ResolvedStep[];
  readonly periodId: string;
  readonly weeks: readonly [number, number];
}

function buildView(document: AttributeModelDocument, cubeId: string): CubeView {
  const structure = new AttributeCubeStructure(document, cubeId);
  const steps = new Map<string, { attributeName: string; labels: ReadonlyMap<string, string> }>();
  const periodNames = new Map<string, string>();
  for (const dimension of document.dimensions) {
    if (dimension.kind === 'time') {
      dimension.members.ids.forEach((id, at) => {
        periodNames.set(id, dimension.members.names[at] as string);
      });
      continue;
    }
    steps.set(dimension.mainItem.attributeId, {
      attributeName: dimension.mainItem.name,
      labels: new Map(
        dimension.mainItems.ids.map((id, at) => [id, dimension.mainItems.names[at] as string]),
      ),
    });
    for (const attribute of dimension.attributes) {
      steps.set(attribute.id, {
        attributeName: attribute.name,
        labels: new Map(
          attribute.values.ids.map((id, at) => [id, attribute.values.descriptions[at] as string]),
        ),
      });
    }
  }
  return { structure, steps, periodNames };
}

function namedStep(step: PathStep, view: CubeView): HistoryScopeStep {
  const names = view.steps.get(step.attributeId);
  return {
    attributeId: step.attributeId,
    valueId: step.valueId,
    attributeName: names?.attributeName ?? step.attributeId,
    label: names?.labels.get(step.valueId) ?? step.valueId,
  };
}

function isPathStep(value: unknown): value is PathStep {
  const step = value as Partial<PathStep> | null;
  return (
    step !== null &&
    typeof step === 'object' &&
    typeof step.attributeId === 'string' &&
    typeof step.valueId === 'string'
  );
}

/** The scope of an attribute edit, or undefined for a row written before the conversion. */
function pathScopeOf(item: AuditItem): PathScope | undefined {
  const scope = item.row.scope as { path?: unknown; periodId?: unknown };
  if (!Array.isArray(scope.path) || !scope.path.every(isPathStep)) {
    return undefined;
  }
  return {
    path: scope.path,
    periodId: typeof scope.periodId === 'string' ? scope.periodId : null,
  };
}

function memberScopeOf(item: AuditItem): MemberScope | undefined {
  const scope = item.row.scope as { members?: unknown; periodId?: unknown };
  if (scope.members === null || typeof scope.members !== 'object') {
    return undefined;
  }
  const members: Record<string, string> = {};
  for (const [dimensionId, memberId] of Object.entries(scope.members as object)) {
    if (typeof memberId === 'string') {
      members[dimensionId] = memberId;
    }
  }
  return { members, periodId: typeof scope.periodId === 'string' ? scope.periodId : null };
}

/**
 * The path a pre-conversion scope became (§4.6). A member the model no longer knows cannot be
 * placed and is left out, which widens the scope: the row is kept rather than hidden.
 */
function legacyPath(scope: MemberScope, document: AttributeModelDocument): PathStep[] {
  const path: PathStep[] = [];
  for (const memberId of Object.values(scope.members)) {
    const resolved = resolveLegacyScope(document, memberId);
    if (resolved === undefined) {
      continue;
    }
    for (const step of resolved.path) {
      if (!path.some((existing) => existing.attributeId === step.attributeId)) {
        path.push(step);
      }
    }
  }
  return path;
}

function periodsMeet(
  structure: AttributeCubeStructure,
  periodId: string | null,
  target: Target,
): boolean {
  if (periodId === null) {
    return true;
  }
  const weeks = structure.periodWeeks.get(periodId);
  // A period the model no longer has cannot be placed: keep the row rather than hide it.
  return weeks === undefined || (weeks[0] < target.weeks[1] && target.weeks[0] < weeks[1]);
}

/**
 * The cheap test for a row with a change summary: only what today's attribute values cannot
 * change rules it out, namely periods that do not meet or two different main items of one
 * dimension. A step on any other attribute may name a value its main items no longer have
 * (D29), so the summary decides.
 */
function stableOverlap(
  scope: PathScope,
  structure: AttributeCubeStructure,
  target: Target,
  document: AttributeModelDocument,
): boolean {
  if (!periodsMeet(structure, scope.periodId, target)) {
    return false;
  }
  const mainItemAttributes = new Set(
    document.dimensions.flatMap((dimension) =>
      dimension.kind === 'standard' ? [dimension.mainItem.attributeId] : [],
    ),
  );
  return !scope.path.some(
    (step) =>
      mainItemAttributes.has(step.attributeId) &&
      target.path.some(
        (wanted) => wanted.attributeId === step.attributeId && wanted.valueId !== step.valueId,
      ),
  );
}

/**
 * The conservative overlap test of §6.3, for a row with no change summary: one attribute on
 * both paths with different values, a main item whose value today differs from a value step
 * of its dimension, or periods that do not meet, rule the row out.
 */
function fullOverlap(
  scope: { path: readonly PathStep[]; periodId: string | null },
  structure: AttributeCubeStructure,
  target: Target,
): boolean {
  if (!periodsMeet(structure, scope.periodId, target)) {
    return false;
  }
  for (const step of scope.path) {
    const wanted = target.path.find((candidate) => candidate.attributeId === step.attributeId);
    if (wanted !== undefined && wanted.valueId !== step.valueId) {
      return false;
    }
  }
  let edit: ResolvedStep[];
  try {
    edit = structure.resolvePath(
      scope.path.filter(
        (step, at, all) => all.findIndex((other) => other.attributeId === step.attributeId) === at,
      ),
    );
  } catch (error) {
    if (error instanceof InvalidPathError) {
      // A value the model no longer has cannot be placed: keep the row.
      return true;
    }
    throw error;
  }
  const crosses = (main: ResolvedStep, value: ResolvedStep): boolean =>
    main.mainItem &&
    !value.mainItem &&
    main.dimension === value.dimension &&
    structure.valuePosition(value.attributeId, main.value) !== value.value;
  return !edit.some((a) => target.resolved.some((b) => crosses(a, b) || crosses(b, a)));
}

/**
 * This row's share of an edit: the changed cells that lie in the target's scope today. Undefined
 * when none does, which hides the edit from this row's history.
 */
export function shareOf(
  summary: ChangeSummary,
  structure: AttributeCubeStructure,
  target: Pick<Target, 'resolved' | 'weeks'>,
  sum: boolean,
): HistoryShare | undefined {
  // Which summary column holds each step's dimension.
  const columns = target.resolved.map((step) =>
    summary.dimensionIds.indexOf(structure.dimensionIds[step.dimension] as string),
  );
  const tupleInScope = summary.tuples.map((tuple) =>
    target.resolved.every((step, s) => {
      const column = columns[s] as number;
      if (column < 0) {
        return false;
      }
      const position = structure.mainItemPosition(step.dimension, tuple[column] as string);
      if (position < 0) {
        return false;
      }
      return step.mainItem
        ? position === step.value
        : structure.valuePosition(step.attributeId, position) === step.value;
    }),
  );
  const [lo, hi] = target.weeks;
  const weekInScope = summary.weekIds.map((weekId) => {
    const week = structure.weekPosition(weekId);
    return week >= lo && week < hi;
  });
  let changedCells = 0;
  let change = 0;
  let allNull = true;
  for (let cell = 0; cell < summary.tupleIndex.length; cell += 1) {
    if (
      tupleInScope[summary.tupleIndex[cell] as number] !== true ||
      weekInScope[summary.weekIndex[cell] as number] !== true
    ) {
      continue;
    }
    changedCells += 1;
    const before = summary.previous[cell] as number;
    const after = summary.value[cell] as number;
    if (!Number.isNaN(before) || !Number.isNaN(after)) {
      allNull = false;
    }
    change += (Number.isNaN(after) ? 0 : after) - (Number.isNaN(before) ? 0 : before);
  }
  if (changedCells === 0) {
    return undefined;
  }
  return sum ? { change: allNull ? null : change, changedCells } : { changedCells };
}

function samePath(a: readonly PathStep[], b: readonly PathStep[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (step, at) => step.attributeId === b[at]?.attributeId && step.valueId === b[at]?.valueId,
    )
  );
}
