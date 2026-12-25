import type { CellEditRequest, CellQuery, HoldRequest } from '@demandpro/domain';
import { ScenarioCubesMachine } from '../cube';
import {
  MemoryBlobStore,
  MemoryLogStore,
  type MemoryLogStoreOptions,
} from '../event_log/memory_stores';
import { genesis } from '../event_log/test_support';
import { encodeDocument, modelDocumentKey, type ModelDocument } from '../model_document/document';
import { buildDemoDocument, dimensionByCode } from '../model_document/test_support';
import {
  ReplicaCellEditService,
  ReplicaCellQueryService,
  ReplicaHoldService,
  type ReasonLookup,
} from './replica_cell_services';
import { ScenarioRegistry } from './scenario_registry';

/** The demo model on the memory stores, with one registry per simulated instance. */
export interface ReplicaHarness {
  readonly log: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly document: ModelDocument;
  readonly machine: ScenarioCubesMachine;
  readonly scenarioId: string;
  readonly worksheetId: string;
  readonly forecastId: string;
  readonly unitsId: string;
  /** A fresh instance: its own registry and services over the shared stores. */
  instance(options?: { maxAttempts?: number; inlineLimitBytes?: number }): ReplicaInstance;
}

export interface ReplicaInstance {
  readonly registry: ScenarioRegistry;
  readonly queries: ReplicaCellQueryService;
  readonly edits: ReplicaCellEditService;
  readonly holds: ReplicaHoldService;
}

export const activeReasons: ReasonLookup = {
  activeByCode: (codes) => Promise.resolve(new Map(codes.map((code) => [code, true]))),
};

export async function replicaHarness(
  document: ModelDocument = buildDemoDocument(),
  logOptions: Omit<MemoryLogStoreOptions, 'initialModelVersion'> = {},
): Promise<ReplicaHarness> {
  const log = new MemoryLogStore({ initialModelVersion: 0, ...logOptions });
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  await blobs.putIfAbsent(modelKey, await encodeDocument(document));
  const entries = document.scenarios.map((scenario) => ({
    ...genesis(scenario.id, document.modelVersion),
    modelKey,
  }));
  await log.switchModel({
    expectedHead: 0,
    nextHead: { version: document.modelVersion, modelKey },
    entries,
  });
  const machine = new ScenarioCubesMachine();
  const forecast = document.measures.find((measure) => measure.code === 'FORECAST');
  const units = document.measures.find((measure) => measure.code === 'UNITS');
  return {
    log,
    blobs,
    document,
    machine,
    scenarioId: document.scenarios[0]?.id as string,
    worksheetId: document.worksheets[0]?.id as string,
    forecastId: forecast?.id as string,
    unitsId: units?.id as string,
    instance(options = {}): ReplicaInstance {
      const registry = new ScenarioRegistry(log, blobs, new ScenarioCubesMachine(), {
        maxScenarios: 2,
        replica: { sleep: () => Promise.resolve(), ...options },
      });
      return {
        registry,
        queries: new ReplicaCellQueryService(registry),
        edits: new ReplicaCellEditService(registry, activeReasons),
        holds: new ReplicaHoldService(registry),
      };
    },
  };
}

/** Ids of the leaf members of a dimension, in member order. */
export function leavesOf(document: ModelDocument, code: string): string[] {
  const { members } = dimensionByCode(document, code);
  const parents = new Set(members.parentIds.filter((id): id is string => id !== null));
  return members.ids.filter((id) => !parents.has(id));
}

/** The root member ("All") of a dimension. */
export function rootOf(document: ModelDocument, code: string): string {
  const { members } = dimensionByCode(document, code);
  return members.ids[members.parentIds.findIndex((id) => id === null)] as string;
}

export function productId(document: ModelDocument): string {
  return dimensionByCode(document, 'PRODUCT').id;
}

export function locationId(document: ModelDocument): string {
  return dimensionByCode(document, 'LOCATION').id;
}

export function editOf(
  harness: ReplicaHarness,
  edit: {
    product: string;
    location: string;
    period: string;
    value: number | null;
    expected: number | null;
    measureId?: string;
    reasonCode?: string;
  },
  options: { dryRun?: boolean } = {},
): CellEditRequest {
  return {
    scenarioId: harness.scenarioId,
    worksheetId: harness.worksheetId,
    edits: [
      {
        members: {
          [productId(harness.document)]: edit.product,
          [locationId(harness.document)]: edit.location,
        },
        measureId: edit.measureId ?? harness.forecastId,
        periodId: edit.period,
        value: edit.value,
        expectedValue: edit.expected,
        reasonCode: edit.reasonCode ?? 'TEST',
      },
    ],
    ...(options.dryRun === true ? { dryRun: true } : {}),
  };
}

export function queryOf(
  harness: ReplicaHarness,
  rows: ReadonlyArray<{ product: string; location: string }>,
  periodIds: readonly string[],
  measureIds: readonly string[] = [harness.forecastId],
): CellQuery {
  return {
    scenarioId: harness.scenarioId,
    worksheetId: harness.worksheetId,
    rows: rows.map((row) => ({
      members: {
        [productId(harness.document)]: row.product,
        [locationId(harness.document)]: row.location,
      },
    })),
    slicers: {},
    measureIds: [...measureIds],
    periodIds: [...periodIds],
  };
}

export function holdOf(
  harness: ReplicaHarness,
  cell: { product: string; location: string; period: string },
  held: boolean,
): HoldRequest {
  return {
    scenarioId: harness.scenarioId,
    worksheetId: harness.worksheetId,
    held,
    cells: [
      {
        members: {
          [productId(harness.document)]: cell.product,
          [locationId(harness.document)]: cell.location,
        },
        measureId: harness.forecastId,
        periodId: cell.period,
      },
    ],
  };
}

/** The week member ids of the time dimension, in order. */
export function weeksOf(document: ModelDocument): string[] {
  const time = document.dimensions.find((dimension) => dimension.kind === 'time');
  const { members } = time as NonNullable<typeof time>;
  const parents = new Set(members.parentIds.filter((id): id is string => id !== null));
  return members.ids.filter((id) => !parents.has(id));
}
