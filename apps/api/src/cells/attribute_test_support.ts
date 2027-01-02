import type { PathStep } from '@demandpro/domain';
import Fastify, { type FastifyInstance } from 'fastify';
import { AttributeHistoryService } from '../attribute_history/history_service';
import { buildAttributeLoadedCube } from '../attribute_cube/attribute_state';
import { ScenarioCubesMachine, type AttributeScenarioState } from '../cube';
import { auditItemsOf } from '../event_log/audit_projection';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { sealBody } from '../event_log/stored_format';
import { genesis } from '../event_log/test_support';
import {
  encodeAttributeDocument,
  type AttributeModelDocument,
} from '../model_document/attribute_document';
import { modelDocumentKey } from '../model_document/document';
import {
  AttributeCellEditService,
  AttributeCellQueryService,
  AttributeHoldService,
} from './attribute_cell_services';
import { AttributeCellDetailService } from './attribute_cell_detail';
import { cellRoutes } from './cell_routes';
import type { OverridePort } from './document_override_service';
import { overrideRoutes } from './override_routes';
import { activeReasons } from './replica_test_support';
import { ScenarioRegistry } from './scenario_registry';

/**
 * An attribute-format model as the head of the memory stores, with the cell and history routes
 * over the scenario replica: what `registerDocumentRoutes` mounts, without the tree services.
 */
export interface AttributeHarness {
  readonly log: MemoryLogStore;
  readonly blobs: MemoryBlobStore;
  readonly audit: MemoryAuditStore;
  readonly document: AttributeModelDocument;
  readonly registry: ScenarioRegistry;
  readonly app: FastifyInstance;
  readonly scenarioId: string;
  /** Runs the audit projection over every log entry it has not projected yet. */
  project(): Promise<void>;
  close(): Promise<void>;
}

const notUsed = (): Promise<never> =>
  Promise.reject(new Error('the tree services are not part of this harness'));
const treeOnly: OverridePort = {
  listReasons: notUsed,
  createReason: notUsed,
  updateReason: notUsed,
  history: notUsed,
};

export interface AttributeHarnessOptions {
  /** Stored values per cube id and measure id (NaN for null); every other column is empty. */
  readonly values?: ReadonlyMap<string, ReadonlyMap<string, Float64Array>>;
  readonly maxLeafCells?: number;
}

export async function attributeHarness(
  document: AttributeModelDocument,
  options: AttributeHarnessOptions = {},
): Promise<AttributeHarness> {
  const log = new MemoryLogStore({ initialModelVersion: 0 });
  const blobs = new MemoryBlobStore();
  const audit = new MemoryAuditStore();
  const modelKey = modelDocumentKey('v1');
  const modelBytes = await encodeAttributeDocument(document);
  await blobs.putIfAbsent(modelKey, modelBytes);
  const machine = new ScenarioCubesMachine();
  const entries = [];
  for (const scenario of document.scenarios) {
    let blobKey: string | undefined;
    if (options.values !== undefined) {
      const state: AttributeScenarioState = {
        kind: 'attribute',
        document,
        cubes: new Map(
          document.cubes.map((cube) => [
            cube.id,
            buildAttributeLoadedCube(document, cube.id, options.values?.get(cube.id)),
          ]),
        ),
        modelBytes,
        catchUpCells: 0,
      };
      blobKey = `bases/${scenario.id}/seed.bin`;
      await blobs.putIfAbsent(blobKey, sealBody(machine.encode(state)));
    }
    entries.push({ ...genesis(scenario.id, document.modelVersion, blobKey), modelKey });
  }
  await log.switchModel({
    expectedHead: 0,
    nextHead: { version: document.modelVersion, modelKey },
    entries,
  });
  const registry = new ScenarioRegistry(log, blobs, machine, {
    maxScenarios: 2,
    replica: { sleep: () => Promise.resolve() },
  });
  const limits = options.maxLeafCells === undefined ? {} : { maxLeafCells: options.maxLeafCells };
  const queries = new AttributeCellQueryService(registry);
  const edits = new AttributeCellEditService(registry, activeReasons, limits);
  const holds = new AttributeHoldService(registry, limits);
  const app = Fastify();
  const attributeHistory = new AttributeHistoryService(
    { document: () => Promise.resolve(document) },
    audit,
    blobs,
    { namesByCode: () => Promise.resolve(new Map([['TEST', 'Test reason']])) },
  );
  await app.register(cellRoutes, {
    prefix: '/api',
    service: { query: notUsed },
    editService: { edit: notUsed },
    holdService: { setHeld: notUsed },
    detailService: new AttributeCellDetailService(registry, attributeHistory),
    attributeService: {
      query: (query) => queries.query(query),
      edit: (request, user) => edits.edit(request, user),
      setHeld: (request, user) => holds.setHeld(request, user),
    },
    resolveUser: () => 'planner@example.test',
  });
  await app.register(overrideRoutes, {
    prefix: '/api',
    service: treeOnly,
    attributeHistory,
  });
  await app.ready();
  const projected = new Map<string, number>();
  return {
    log,
    blobs,
    audit,
    document,
    registry,
    app,
    scenarioId: document.scenarios[0]?.id as string,
    async project() {
      for (const scenario of document.scenarios) {
        const tail = (await log.tail(scenario.id))?.version ?? 0;
        const from = (projected.get(scenario.id) ?? 0) + 1;
        if (tail < from) {
          continue;
        }
        for (const entry of await log.range(scenario.id, from, tail)) {
          await audit.putAudit(await auditItemsOf(entry, blobs));
        }
        projected.set(scenario.id, tail);
      }
    },
    close: () => app.close(),
  };
}

/** A path step on an attribute value or main item. */
export function step(attributeId: string, valueId: string): PathStep {
  return { attributeId, valueId };
}
