import { generateTimeMembers } from '@demandpro/calendar';
import type { TimeConfiguration } from '@demandpro/domain';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { sealBody } from '../event_log/stored_format';
import { gunzipSync } from 'node:zlib';
import type { StateMachine } from '../event_log/scenario_replica';
import {
  cellCountSource,
  cellKey,
  cellMachine,
  cellModelDocument,
  genesis,
  type CellState,
} from '../event_log/test_support';
import {
  encodeDocument,
  ID_KINDS,
  modelDocumentKey,
  type DocumentCube,
  type DocumentDimension,
  type IdKind,
  type MemberColumns,
  type ModelDocument,
} from './document';
import { ModelCache } from './loaded_model';
import { ModelChangeService, type ModelChangeServiceOptions } from './model_change_service';
import { replicaCopier } from './scenario_copy';

export interface DemoOptions {
  /** Leaf products: ten to a family, ten families to a category. */
  readonly products?: number;
  /** Leaf locations (sites): five to a region. */
  readonly locations?: number;
  /** Calendar years from 2026. */
  readonly years?: number;
  /** Whether the cube holds the full product × location cross product. */
  readonly intersections?: boolean;
}

const TIME: TimeConfiguration = {
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2026,
  horizonEndYear: 2027,
};

/** Hands out ids from one counter per kind, in the order the demo model creates them. */
export class Counters {
  private readonly next: Record<IdKind, number>;

  /** Starts every kind at 1, or at `first[kind]` to follow on from an earlier document's ids. */
  public constructor(first?: Readonly<Record<IdKind, number>>) {
    this.next = Object.fromEntries(ID_KINDS.map((kind) => [kind, first?.[kind] ?? 1])) as Record<
      IdKind,
      number
    >;
  }

  public take(kind: IdKind): string {
    const id = this.next[kind];
    this.next[kind] += 1;
    return String(id);
  }

  public snapshot(): Record<IdKind, number> {
    return { ...this.next };
  }
}

export function emptyColumns(time: boolean): MemberColumns {
  return {
    ids: [],
    codes: [],
    names: [],
    parentIds: [],
    levelIds: [],
    sortOrders: [],
    attributes: {},
    ...(time ? { startDates: [], endDates: [], statuses: [] } : {}),
  };
}

export function addMember(
  columns: MemberColumns,
  member: {
    id: string;
    code: string;
    name: string;
    parentId: string | null;
    levelId: string | null;
    sortOrder: number;
    start?: string;
    end?: string;
    status?: 'open' | 'closed';
  },
): void {
  columns.ids.push(member.id);
  columns.codes.push(member.code);
  columns.names.push(member.name);
  columns.parentIds.push(member.parentId);
  columns.levelIds.push(member.levelId);
  columns.sortOrders.push(member.sortOrder);
  columns.startDates?.push(member.start ?? null);
  columns.endDates?.push(member.end ?? null);
  columns.statuses?.push(member.status ?? null);
}

/** A tree dimension whose leaves are `leaves`, `fanOut` to a parent at each of `levelNames`. */
function treeDimension(
  counters: Counters,
  code: string,
  name: string,
  levelNames: readonly string[],
  leaves: number,
  fanOut: number,
): { dimension: DocumentDimension; leafIds: string[] } {
  const id = counters.take('dimension');
  const levels = levelNames.map((levelName, depth) => ({
    id: counters.take('level'),
    name: levelName,
    depth,
  }));
  const members = emptyColumns(false);
  members.attributes['group'] = [];
  const rootId = counters.take('member');
  addMember(members, {
    id: rootId,
    code: 'ALL',
    name: 'All',
    parentId: null,
    levelId: null,
    sortOrder: 0,
  });
  members.attributes['group']?.push(null);

  // Counts per level, leaf level last.
  const counts: number[] = [leaves];
  while (counts.length < levels.length) {
    counts.unshift(Math.max(1, Math.ceil((counts[0] as number) / fanOut)));
  }
  let parents: string[] = [rootId];
  let leafIds: string[] = [];
  counts.forEach((count, depth) => {
    const level = levels[depth];
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const memberId = counters.take('member');
      const parent = parents[Math.floor(i / fanOut)] ?? parents[parents.length - 1];
      addMember(members, {
        id: memberId,
        code: `${code}-${String(depth)}-${String(i)}`,
        name: `${levelNames[depth] as string} ${String(i)}`,
        parentId: parent as string,
        levelId: level?.id ?? null,
        sortOrder: i,
      });
      members.attributes['group']?.push(i % 2 === 0 ? 'even' : null);
      ids.push(memberId);
    }
    parents = ids;
    leafIds = ids;
  });
  return { dimension: { id, code, name, kind: 'standard', levels, members }, leafIds };
}

export function timeDimension(
  counters: Counters,
  years: number,
  configuration?: TimeConfiguration,
): DocumentDimension {
  const config: TimeConfiguration = configuration ?? {
    ...TIME,
    horizonEndYear: TIME.horizonStartYear + years - 1,
  };
  const generated = generateTimeMembers(config);
  const levelNames = ['Year', 'Quarter', 'Month', 'Week'];
  const levels = levelNames.map((levelName, depth) => ({
    id: counters.take('level'),
    name: levelName,
    depth,
  }));
  const members = emptyColumns(true);
  const rootId = counters.take('member');
  addMember(members, {
    id: rootId,
    code: 'ALL',
    name: 'All',
    parentId: null,
    levelId: null,
    sortOrder: 0,
  });
  const ids = new Map<string, string>();
  const ordered = [...generated].sort(
    (a, b) => a.levelIndex - b.levelIndex || a.sortOrder - b.sortOrder,
  );
  for (const period of ordered) {
    const id = counters.take('member');
    ids.set(period.id, id);
    addMember(members, {
      id,
      code: period.code,
      name: period.name,
      parentId: period.parentId === undefined ? rootId : (ids.get(period.parentId) as string),
      levelId: levels[period.levelIndex]?.id ?? null,
      sortOrder: period.sortOrder,
      start: period.startDate,
      end: period.endDate,
      status: period.status,
    });
  }
  return {
    id: counters.take('dimension'),
    code: 'TIME',
    name: 'Time',
    kind: 'time',
    levels,
    members,
  };
}

/**
 * The demo model in document form: Product (Category › Family › Product) × Location
 * (Region › Site) × Time, a DEMAND cube with three measures, a Baseline scenario and one
 * worksheet. `products` and `locations` size it; the scale target of design §13.1 is
 * 5,000 × 10.
 */
export function buildDemoDocument(options: DemoOptions = {}): ModelDocument {
  const { products = 12, locations = 4, years = 2, intersections = true } = options;
  const counters = new Counters();
  const product = treeDimension(
    counters,
    'PRODUCT',
    'Product',
    ['Category', 'Family', 'Product'],
    products,
    10,
  );
  const location = treeDimension(
    counters,
    'LOCATION',
    'Location',
    ['Region', 'Site'],
    locations,
    5,
  );
  const time = timeDimension(counters, years);

  const ids: string[] = [];
  const productColumn: string[] = [];
  const locationColumn: string[] = [];
  if (intersections) {
    for (const productId of product.leafIds) {
      for (const locationId of location.leafIds) {
        ids.push(counters.take('intersection'));
        productColumn.push(productId);
        locationColumn.push(locationId);
      }
    }
  }
  const cube: DocumentCube = {
    id: counters.take('cube'),
    code: 'DEMAND',
    name: 'Demand',
    dimensionIds: [product.dimension.id, location.dimension.id],
    intersections: { ids, members: [productColumn, locationColumn] },
  };

  const units = counters.take('measure');
  const forecast = counters.take('measure');
  const price = counters.take('measure');
  const number = {
    decimals: 0,
    thousandsSeparator: true,
    negativeStyle: 'minus' as const,
    nullDisplay: '—',
  };
  const aggregation = { default: 'sum' as const };
  const firstWeek = time.members.ids[time.members.ids.length - 1] as string;
  const firstYear = time.members.ids[1] as string;

  const document: ModelDocument = {
    format: 1,
    modelVersion: 1,
    nextId: counters.snapshot(),
    time: { ...TIME, horizonEndYear: TIME.horizonStartYear + years - 1 },
    dimensions: [product.dimension, location.dimension, time],
    cubes: [cube],
    measures: [
      {
        id: units,
        code: 'UNITS',
        name: 'Units',
        cubeId: cube.id,
        displayOrder: 0,
        aggregation,
        editable: false,
        spreadFallback: 'equal',
        numberFormat: number,
      },
      {
        id: forecast,
        code: 'FORECAST',
        name: 'Forecast',
        cubeId: cube.id,
        displayOrder: 1,
        aggregation,
        editable: true,
        spreadFallback: 'equal',
        override: { baselineMeasureId: units, reasonRequiredAbovePct: 20 },
        numberFormat: number,
      },
      {
        id: price,
        code: 'PRICE',
        name: 'Price',
        cubeId: cube.id,
        displayOrder: 2,
        aggregation: { default: 'weightedAverage', weightMeasureId: units },
        editable: false,
        spreadFallback: 'reject',
        numberFormat: { ...number, decimals: 2 },
      },
    ],
    worksheets: [
      {
        id: counters.take('worksheet'),
        name: 'Demand plan',
        rowDimensionIds: [product.dimension.id, location.dimension.id],
        slicerDimensionIds: [],
        measureIds: [units, forecast],
        horizon: { startPeriodId: firstYear, endPeriodId: firstWeek },
        defaultView: { rowDepths: { [product.dimension.id]: 1 }, timeDepth: 1 },
        hideNonDimensionedMeasures: false,
      },
    ],
    scenarios: [
      {
        id: counters.take('scenario'),
        code: 'BASE',
        name: 'Baseline',
        isDefault: true,
        status: 'active',
      },
    ],
  };
  document.nextId = counters.snapshot();
  return document;
}

/** A deep copy that a test can break on purpose. */
export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function dimensionByCode(document: ModelDocument, code: string): DocumentDimension {
  const dimension = document.dimensions.find((d) => d.code === code);
  if (dimension === undefined) {
    throw new Error(`no dimension ${code}`);
  }
  return dimension;
}

export function memberIdByCode(
  document: ModelDocument,
  dimensionCode: string,
  code: string,
): string {
  const { members } = dimensionByCode(document, dimensionCode);
  const row = members.codes.indexOf(code);
  if (row < 0) {
    throw new Error(`no member ${code}`);
  }
  return members.ids[row] as string;
}

export function levelIdByName(
  document: ModelDocument,
  dimensionCode: string,
  name: string,
): string {
  const level = dimensionByCode(document, dimensionCode).levels.find((l) => l.name === name);
  if (level === undefined) {
    throw new Error(`no level ${name}`);
  }
  return level.id;
}

/** The cell-level test state laid out on a real model document: its cubes' intersections. */
function cellLayout(model: Uint8Array): Uint8Array {
  const document = JSON.parse(gunzipSync(model).toString('utf8')) as ModelDocument;
  return cellModelDocument(
    document.modelVersion,
    document.cubes.flatMap((cube) => cube.intersections.ids),
  );
}

/** The cell machine of the event-log tests, reading the model documents of this module. */
export const documentCellMachine: StateMachine<CellState> = {
  ...cellMachine,
  empty: (model) => cellMachine.empty(model === undefined ? undefined : cellLayout(model)),
  rebase: (state, model, fromEpoch, toEpoch) =>
    cellMachine.rebase(
      state,
      model === undefined ? undefined : cellLayout(model),
      fromEpoch,
      toEpoch,
    ),
};

/** Model version 1 of the demo model on the memory stores, behind a {@link ModelChangeService}. */
export interface ChangeHarness {
  readonly service: ModelChangeService;
  readonly log: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly document: ModelDocument;
  readonly scenarioId: string;
}

/**
 * Model version 1 on the memory stores: the demo document under its key, and each scenario
 * started from a cell-machine base holding `counts` (measure, intersection, non-null cells,
 * one per week). Scenario copies go through a replica of the cell machine.
 */
export async function changeHarness(
  counts: readonly (readonly [string, string, number])[] = [],
  document: ModelDocument = buildDemoDocument(),
  serviceOptions: Partial<ModelChangeServiceOptions> = {},
): Promise<ChangeHarness> {
  const log = new MemoryLogStore({ initialModelVersion: 0 });
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(modelKey, await encodeDocument(document));
  const entries = [];
  for (const scenario of document.scenarios) {
    const baseKey = `bases/${scenario.id}`;
    const cells = new Map<string, number>();
    for (const [measureId, intersectionId, count] of counts) {
      for (let week = 0; week < count; week += 1) {
        cells.set(cellKey(measureId, intersectionId, `w${String(week)}`), week + 1);
      }
    }
    const intersections = new Set(document.cubes.flatMap((cube) => cube.intersections.ids));
    await blobs.putIfAbsent(baseKey, sealBody(cellMachine.encode({ cells, intersections })));
    entries.push({ ...genesis(scenario.id, 1, baseKey), modelKey });
  }
  await log.switchModel({ expectedHead: 0, nextHead: { version: 1, modelKey }, entries });
  let writes = 0;
  const service = new ModelChangeService({
    log,
    blobs,
    cache: new ModelCache(blobs),
    countSource: cellCountSource,
    newId: () => `w${String((writes += 1))}`,
    retryDelayMs: 1,
    copier: replicaCopier(log, blobs, documentCellMachine, (state) => ({
      copiedValues: state.cells.size,
      copiedHolds: 0,
    })),
    ...serviceOptions,
  });
  return { service, log, blobs, document, scenarioId: document.scenarios[0]!.id };
}
