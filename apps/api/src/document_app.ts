import type { AggregatorRegistry } from '@demandpro/aggregation';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import compress from '@fastify/compress';
import { requireAdmin } from './auth/authorization';
import { AttributeHistoryService } from './attribute_history/history_service';
import {
  AttributeCellEditService,
  AttributeCellDetailService,
  AttributeCellQueryService,
  AttributeHoldService,
  DocumentOverrideService,
  ReasonService,
  ReplicaCellEditService,
  ReplicaCellQueryService,
  ReplicaHoldService,
  ScenarioRegistry,
  attributeStateOf,
  cellRoutes,
  overrideRoutes,
  type ReasonStore,
} from './cells';
import { ScenarioCubesMachine, scenarioCountSource } from './cube';
import type { AuditStore } from './event_log/audit_projection';
import type { CompactionRequester } from './event_log/compaction_requests';
import type { BlobStore, LogStore } from './event_log/log_store';
import { StoreImportJobs } from './import_jobs/store_import_jobs';
import { importRoutes, type ImportRoutesOptions } from './import_jobs/import_routes';
import type { ImportJobStore } from './import_pipeline/job_store';
import { adminModelRoutes } from './model/admin_routes';
import { cubesCopier, DocumentReadService, ModelCache, ModelChangeService } from './model_document';
import { AttributeModelChangeService } from './model_document/attribute_change_service';
import { createModelHeadHealthProbe, readRoutes } from './read';

/** The stores of the S3 + DynamoDB backend (design §2), however they are provided. */
export interface DocumentStores {
  readonly log: LogStore;
  readonly blobs: BlobStore;
  readonly audit: AuditStore;
  readonly reasons: ReasonStore;
  readonly jobs: ImportJobStore;
  /** Asks the compaction Lambda for a base; without it nothing asks (local development). */
  readonly compaction?: CompactionRequester;
}

export interface DocumentAppOptions {
  readonly aggregators?: AggregatorRegistry;
  readonly resolveUser?: (request: FastifyRequest) => string | undefined;
  readonly log?: (event: string, fields: Record<string, unknown>) => void;
  /** Registers the admin import endpoints; the `jobs` are those of `stores`. */
  readonly imports?: Omit<ImportRoutesOptions, 'jobs'>;
}

/** The shape of a scenario id; anything else is not looked up. */
const SCENARIO_ID = /^[1-9]\d{0,17}$/;

/** Responses smaller than this are not worth compressing. */
const COMPRESSION_THRESHOLD_BYTES = 1024;

/** The services every function over the stores shares: the replica registry and the model service. */
export interface DocumentServices {
  readonly machine: ScenarioCubesMachine;
  readonly scenarios: ScenarioRegistry;
  readonly models: ModelChangeService;
  /** The admin changes of a model in the attribute format (tech spec §4.5, D27). */
  readonly attributeModels: AttributeModelChangeService;
  readonly reasons: ReasonService;
}

export function createDocumentServices(
  stores: DocumentStores,
  options: Pick<DocumentAppOptions, 'aggregators'> = {},
): DocumentServices {
  const { log, blobs } = stores;
  const machine = new ScenarioCubesMachine(
    options.aggregators === undefined ? {} : { cube: { registry: options.aggregators } },
  );
  const scenarios = new ScenarioRegistry(log, blobs, machine, {
    ...(stores.compaction === undefined ? {} : { compaction: stores.compaction }),
  });
  const copier = cubesCopier(log, blobs, machine);
  const aggregatorCheck =
    options.aggregators === undefined
      ? {}
      : {
          isCustomAggregatorRegistered: (name: string) =>
            options.aggregators?.hasCustom(name) ?? false,
        };
  const models = new ModelChangeService({
    log,
    blobs,
    cache: new ModelCache(blobs),
    countSource: scenarioCountSource,
    copier,
    ...aggregatorCheck,
  });
  const attributeModels = new AttributeModelChangeService({
    log,
    blobs,
    countSource: scenarioCountSource,
    copier,
    ...aggregatorCheck,
  });
  return {
    machine,
    scenarios,
    models,
    attributeModels,
    reasons: new ReasonService(stores.reasons),
  };
}

/**
 * Registers every route of the API over the S3 + DynamoDB stores: the read endpoints on the
 * model head and document, cell queries, edits and holds on the scenario replica, override
 * reasons and history, the admin model changes on the model document, and the imports.
 */
export function registerDocumentRoutes(
  app: FastifyInstance,
  stores: DocumentStores,
  options: DocumentAppOptions = {},
): void {
  const { log, blobs } = stores;
  const { scenarios, reasons, models, attributeModels } = createDocumentServices(stores, options);
  const logEvent = (event: string, fields: Record<string, unknown>): void => {
    if (options.log === undefined) {
      app.log.info(fields, event);
    } else {
      options.log(event, fields);
    }
  };
  const userOf = options.resolveUser === undefined ? {} : { resolveUser: options.resolveUser };

  void app.register(compress, {
    global: true,
    threshold: COMPRESSION_THRESHOLD_BYTES,
    encodings: ['br', 'gzip'],
  });
  void app.register(readRoutes, {
    prefix: '/api',
    service: new DocumentReadService({ log, cache: new ModelCache(blobs) }),
    aggregators: options.aggregators,
    health: createModelHeadHealthProbe(log),
    attributeModel: attributeModels,
  });
  const registry = options.aggregators === undefined ? {} : { registry: options.aggregators };
  const attributeQueries = new AttributeCellQueryService(scenarios, options.aggregators);
  const attributeEdits = new AttributeCellEditService(scenarios, reasons, {
    ...registry,
    log: logEvent,
  });
  const attributeHolds = new AttributeHoldService(scenarios, { log: logEvent });
  const attributeHistory = new AttributeHistoryService(
    {
      document: (scenarioId) =>
        SCENARIO_ID.test(scenarioId)
          ? scenarios.read(scenarioId, (view) => attributeStateOf(view.state).document)
          : Promise.resolve(undefined),
    },
    stores.audit,
    blobs,
    reasons,
  );
  void app.register(cellRoutes, {
    prefix: '/api',
    service: new ReplicaCellQueryService(scenarios, options.aggregators),
    ...userOf,
    editService: new ReplicaCellEditService(scenarios, reasons, { ...registry, log: logEvent }),
    holdService: new ReplicaHoldService(scenarios),
    detailService: new AttributeCellDetailService(scenarios, attributeHistory),
    // Row paths (D28): the same endpoints on a model in the attribute format.
    attributeService: {
      query: (query) => attributeQueries.query(query),
      edit: (request, user) => attributeEdits.edit(request, user),
      setHeld: (request, user) => attributeHolds.setHeld(request, user),
    },
  });
  void app.register(overrideRoutes, {
    prefix: '/api',
    service: new DocumentOverrideService(scenarios, reasons, stores.audit),
    attributeHistory,
    adminPreHandler: requireAdmin,
  });
  void app.register(adminModelRoutes, {
    service: models,
    getActor: (request) => request.user?.email ?? (request.sessionUser?.email as string),
    preHandler: requireAdmin,
    attribute: { service: attributeModels },
  });
  if (options.imports !== undefined) {
    void app.register(importRoutes, { ...options.imports, jobs: new StoreImportJobs(stores.jobs) });
  }
}
