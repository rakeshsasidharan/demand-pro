import {
  AggregatorsResponseSchema,
  AnyModelResponseSchema,
  AttributeCellQueryResultSchema,
  AttributeHistoryResultSchema,
  HoldResultSchema,
  OverrideReasonSchema,
  AttributeIntersectionsResponseSchema,
  AttributeMembersPayloadSchema,
  AttributeWorksheetSchema,
  AttributeWorksheetsResponseSchema,
  type AttributeCellEditRequest,
  AttributeCellDetailSchema,
  type AttributeCellQuery,
  type AttributeHoldRequest,
  type CreateOverrideReason,
  type UpdateOverrideReason,
  CellEditResultSchema,
  HealthResponseSchema,
  MembersResponseSchema,
  SessionUserSchema,
  VersionsSchema,
  WorksheetSchema,
  type CreateCube,
  type CopyScenario,
  type CreateScenario,
  type UpdateScenario,
  type GenerateIntersections,
  type UpdateCube,
  type TimeConfiguration,
  type CreateAttribute,
  type CreateAttributeDimension,
  type CreateAttributeMeasure,
  type CreateAttributeValue,
  type CreateAttributeWorksheet,
  type CreateMainItem,
  type UpdateAttribute,
  type UpdateAttributeDimension,
  type UpdateAttributeMeasure,
  type UpdateAttributeValue,
  type UpdateAttributeWorksheet,
  type UpdateMainItem,
} from '@demandpro/domain';
import { z } from 'zod';
import type { ApiClient } from './api_client';
import { ApiError } from './api_error';
import type { HealthStatus } from '../health/wake_up';
import {
  ImportJobSchema,
  ImportReportSchema,
  UploadTargetSchema,
  type CreateImportBody,
} from './import_contracts';

/** What every admin mutation answers: the changed record and the new `model_version`. */
const GenerateResultSchema = z.object({
  data: z.object({
    combinations: z.number().int(),
    created: z.number().int(),
    alreadyExisting: z.number().int(),
  }),
  modelVersion: z.number().int(),
});

/** `GET /override-reasons` and `GET /admin/override-reasons`. */
const OverrideReasonsSchema = z.object({ reasons: z.array(OverrideReasonSchema) });
/** What creating or renaming a reason code answers. */
const OverrideReasonResultSchema = z.object({ data: OverrideReasonSchema });

/** The cell `GET /cells/detail` is asked about: the history request plus the worksheet. */
export interface CellDetailRequest {
  readonly scenarioId: string;
  readonly worksheetId: string;
  readonly measureId: string;
  readonly periodId: string;
  readonly path: ReadonlyArray<{ readonly attributeId: string; readonly valueId: string }>;
}

/** The cell `GET /cells/history` is asked about; the row path is sent as JSON (tech spec §8.5). */
export interface HistoryRequest {
  readonly scenarioId: string;
  readonly measureId: string;
  readonly periodId: string;
  readonly path: ReadonlyArray<{ readonly attributeId: string; readonly valueId: string }>;
  /** The `next` of the page before. */
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
}

const MutatedSchema = z.object({ data: z.unknown(), modelVersion: z.number().int() });

/** What an attribute value file import answers: the report, which holds the file's problems. */
const ValuesImportedSchema = z.object({
  data: ImportReportSchema,
  modelVersion: z.number().int(),
});

/** `GET /worksheets` in either format: tree worksheets, or attribute worksheets with `rows`. */
const AnyWorksheetListSchema = z.union([
  z.array(WorksheetSchema),
  AttributeWorksheetsResponseSchema,
]);

/** A worksheet in either model format: `rowDimensionIds` on the tree model, `rows` on the attribute one. */
const AnyWorksheetSchema = z.union([WorksheetSchema, AttributeWorksheetSchema]);

const dimensionUrl = (dimensionId: string): string =>
  `/api/admin/dimensions/${encodeURIComponent(dimensionId)}`;

const attributeUrl = (dimensionId: string, attributeId: string): string =>
  `${dimensionUrl(dimensionId)}/attributes/${encodeURIComponent(attributeId)}`;

/** Typed calls for the endpoints of tech spec §8.1 that the app shell uses. */
export function createEndpoints(client: ApiClient) {
  return {
    /**
     * `GET /api/health` (§15.3): `resuming` while the database wakes up or the cube loads, which
     * the gateway may also answer as 502/504 or by dropping the connection. Anything else throws.
     */
    health: async (signal?: AbortSignal): Promise<HealthStatus> => {
      try {
        await client.execute('/api/health', signal === undefined ? {} : { signal });
        return 'ok';
      } catch (error) {
        if (
          error instanceof ApiError &&
          (error.isNetworkError || [502, 503, 504].includes(error.status))
        ) {
          return 'resuming';
        }
        throw error;
      }
    },
    /**
     * The environment name `GET /api/health` reports (`dev`, `prod`), for the sidebar badge.
     * Undefined when the backend does not say.
     */
    environment: async (signal?: AbortSignal): Promise<string | undefined> =>
      (await client.get('/api/health', HealthResponseSchema, signal)).environment,
    /** `POST /auth/logout`: clears the session cookies. */
    signOut: () => client.post('/auth/logout'),
    session: (signal?: AbortSignal) => client.get('/api/me', SessionUserSchema, signal),
    /**
     * `GET /model` (§8.1) in the format of the head model: the tree payload of a model that is
     * not converted yet (§4.6), or the attribute payload with `format: 2` (D27). Pages branch on
     * the format and ask for the conversion when it is a tree.
     */
    anyModel: (signal?: AbortSignal) => client.get('/api/model', AnyModelResponseSchema, signal),
    /** `GET /worksheets` in the format of the head model. */
    anyWorksheets: (signal?: AbortSignal) =>
      client.get('/api/worksheets', AnyWorksheetListSchema, signal),
    /** `GET /dimensions/:id/members` of a standard dimension on the attribute model (§8.2). */
    attributeMembers: (dimensionId: string, signal?: AbortSignal) =>
      client.get(
        `/api/dimensions/${encodeURIComponent(dimensionId)}/members`,
        AttributeMembersPayloadSchema,
        signal,
      ),
    /** `GET /aggregators`: the custom aggregators registered on the server, with their flags. */
    aggregators: async (signal?: AbortSignal) =>
      (await client.get('/api/aggregators', AggregatorsResponseSchema, signal)).aggregators,
    /** `GET /dimensions/:id/members` of the time dimension, which keeps its tree (§8.2, D3). */
    members: (dimensionId: string, signal?: AbortSignal) =>
      client.get(
        `/api/dimensions/${encodeURIComponent(dimensionId)}/members`,
        MembersResponseSchema,
        signal,
      ),
    /** `GET /worksheets/:id` in the format of the head model. */
    anyWorksheet: (id: string, signal?: AbortSignal) =>
      client.get(`/api/worksheets/${encodeURIComponent(id)}`, AnyWorksheetSchema, signal),
    /** The attribute model's read and cell endpoints (§8.2 to §8.4, D28). */
    attribute: {
      /** `GET /dimensions/:id/members` of a standard dimension: its main items and attributes. */
      members: (dimensionId: string, signal?: AbortSignal) =>
        client.get(
          `/api/dimensions/${encodeURIComponent(dimensionId)}/members`,
          AttributeMembersPayloadSchema,
          signal,
        ),
      /** `GET /cubes/:id/intersections`: main item positions per cube dimension. */
      intersections: (cubeId: string, signal?: AbortSignal) =>
        client.get(
          `/api/cubes/${encodeURIComponent(cubeId)}/intersections`,
          AttributeIntersectionsResponseSchema,
          signal,
        ),
      /** `POST /cells/query` on row paths (§8.3). */
      cellsQuery: (query: AttributeCellQuery) =>
        client.postJson('/api/cells/query', query, AttributeCellQueryResultSchema),
      /** `PATCH /cells` on row paths (§8.4): an ordered edit batch, or its dry run. */
      cellsEdit: (request: AttributeCellEditRequest) =>
        client.sendJson('PATCH', '/api/cells', request, CellEditResultSchema),
      /** `POST /holds` on row paths (§8.5): holds or releases the open leaves under each cell. */
      setHeld: (request: AttributeHoldRequest) =>
        client.postJson('/api/holds', request, HoldResultSchema),
      /** `GET /cells/detail` (§8.3): the override and hold detail of one hovered or focused cell. */
      cellDetail: (request: CellDetailRequest, signal?: AbortSignal) => {
        const params = new URLSearchParams({
          scenarioId: request.scenarioId,
          worksheetId: request.worksheetId,
          measureId: request.measureId,
          periodId: request.periodId,
          path: JSON.stringify(request.path),
        });
        return client.get(
          `/api/cells/detail?${params.toString()}`,
          AttributeCellDetailSchema,
          signal,
        );
      },
      /** `GET /cells/history` for a row path (§8.5): one page of edits, newest first. */
      history: (request: HistoryRequest, signal?: AbortSignal) => {
        const params = new URLSearchParams({
          scenarioId: request.scenarioId,
          measureId: request.measureId,
          periodId: request.periodId,
          path: JSON.stringify(request.path),
        });
        if (request.limit !== undefined) {
          params.set('limit', String(request.limit));
        }
        if (request.cursor !== undefined) {
          params.set('cursor', request.cursor);
        }
        return client.get(
          `/api/cells/history?${params.toString()}`,
          AttributeHistoryResultSchema,
          signal,
        );
      },
    },
    /** `GET /override-reasons` (§8.5): the active reason codes a planner can pick. */
    overrideReasons: async (signal?: AbortSignal) =>
      (await client.get('/api/override-reasons', OverrideReasonsSchema, signal)).reasons,
    admin: {
      /** `GET /admin/override-reasons`: every reason code, active or not, in display order. */
      overrideReasons: async (signal?: AbortSignal) =>
        (await client.get('/api/admin/override-reasons', OverrideReasonsSchema, signal)).reasons,
      createOverrideReason: (body: CreateOverrideReason) =>
        client.postJson('/api/admin/override-reasons', body, OverrideReasonResultSchema),
      /** Rename, reorder (`sortOrder`), deactivate or activate a reason code. */
      updateOverrideReason: (id: string, body: UpdateOverrideReason) =>
        client.sendJson(
          'PATCH',
          `/api/admin/override-reasons/${encodeURIComponent(id)}`,
          body,
          OverrideReasonResultSchema,
        ),
      deleteScenario: (id: string) =>
        client.sendJson(
          'DELETE',
          `/api/admin/scenarios/${encodeURIComponent(id)}`,
          undefined,
          MutatedSchema,
        ),
      deleteWorksheet: (id: string) =>
        client.sendJson(
          'DELETE',
          `/api/admin/worksheets/${encodeURIComponent(id)}`,
          undefined,
          MutatedSchema,
        ),
      createScenario: (body: CreateScenario) =>
        client.postJson('/api/admin/scenarios', body, MutatedSchema),
      updateScenario: (id: string, body: UpdateScenario) =>
        client.sendJson(
          'PATCH',
          `/api/admin/scenarios/${encodeURIComponent(id)}`,
          body,
          MutatedSchema,
        ),
      /** `POST /admin/scenarios/:id:copy`: a new scenario holding the source's values. */
      copyScenario: (id: string, body: CopyScenario) =>
        client.postJson(
          `/api/admin/scenarios/${encodeURIComponent(id)}::copy`,
          body,
          MutatedSchema,
        ),
      deleteMeasure: (id: string) =>
        client.sendJson(
          'DELETE',
          `/api/admin/measures/${encodeURIComponent(id)}`,
          undefined,
          MutatedSchema,
        ),
      createCube: (body: CreateCube) => client.postJson('/api/admin/cubes', body, MutatedSchema),
      updateCube: (id: string, body: UpdateCube) =>
        client.sendJson('PATCH', `/api/admin/cubes/${encodeURIComponent(id)}`, body, MutatedSchema),
      deleteCube: (id: string) =>
        client.sendJson(
          'DELETE',
          `/api/admin/cubes/${encodeURIComponent(id)}`,
          undefined,
          MutatedSchema,
        ),
      /** `POST /admin/cubes/:id/intersections:generate` (§8.1). */
      generateIntersections: (id: string, body: GenerateIntersections) =>
        client.postJson(
          `/api/admin/cubes/${encodeURIComponent(id)}/intersections:generate`,
          body,
          GenerateResultSchema,
        ),
      /** `PUT /admin/time-configuration` (§8.1): configuration, horizon and closed-through date. */
      updateTimeConfiguration: (config: TimeConfiguration) =>
        client.sendJson('PUT', '/api/admin/time-configuration', config, MutatedSchema),
      deleteDimension: (id: string) =>
        client.sendJson(
          'DELETE',
          `/api/admin/dimensions/${encodeURIComponent(id)}`,
          undefined,
          MutatedSchema,
        ),
      /** Attribute model (D27): a dimension is created with its main item's name. */
      createAttributeDimension: (body: CreateAttributeDimension) =>
        client.postJson('/api/admin/dimensions', body, MutatedSchema),
      updateAttributeDimension: (id: string, body: UpdateAttributeDimension) =>
        client.sendJson('PATCH', dimensionUrl(id), body, MutatedSchema),
      createAttribute: (dimensionId: string, body: CreateAttribute) =>
        client.postJson(`${dimensionUrl(dimensionId)}/attributes`, body, MutatedSchema),
      updateAttribute: (dimensionId: string, attributeId: string, body: UpdateAttribute) =>
        client.sendJson(
          'PATCH',
          `${dimensionUrl(dimensionId)}/attributes/${encodeURIComponent(attributeId)}`,
          body,
          MutatedSchema,
        ),
      /** Refused with `409 model_constraint` naming the worksheets that group by it (D16). */
      deleteAttribute: (dimensionId: string, attributeId: string) =>
        client.sendJson(
          'DELETE',
          `${dimensionUrl(dimensionId)}/attributes/${encodeURIComponent(attributeId)}`,
          undefined,
          MutatedSchema,
        ),
      /** One attribute's value list (#226): add, edit the description, delete (D16). */
      createAttributeValue: (
        dimensionId: string,
        attributeId: string,
        body: CreateAttributeValue,
      ) => client.postJson(`${attributeUrl(dimensionId, attributeId)}/values`, body, MutatedSchema),
      updateAttributeValue: (
        dimensionId: string,
        attributeId: string,
        valueId: string,
        body: UpdateAttributeValue,
      ) =>
        client.sendJson(
          'PATCH',
          `${attributeUrl(dimensionId, attributeId)}/values/${encodeURIComponent(valueId)}`,
          body,
          MutatedSchema,
        ),
      /** Refused with `409 model_constraint` naming the main items that use it (D16). */
      deleteAttributeValue: (dimensionId: string, attributeId: string, valueId: string) =>
        client.sendJson(
          'DELETE',
          `${attributeUrl(dimensionId, attributeId)}/values/${encodeURIComponent(valueId)}`,
          undefined,
          MutatedSchema,
        ),
      /** A value file (`code,description`) as text; a file with problems changes nothing. */
      importAttributeValues: (
        dimensionId: string,
        attributeId: string,
        body: { csv: string; fileName?: string },
      ) =>
        client.postJson(
          `${attributeUrl(dimensionId, attributeId)}/values:import`,
          body,
          ValuesImportedSchema,
        ),
      createMainItem: (dimensionId: string, body: CreateMainItem) =>
        client.postJson(`${dimensionUrl(dimensionId)}/members`, body, MutatedSchema),
      /** A rename, or a change of attribute values picked from their lists (D29). */
      updateMainItem: (dimensionId: string, itemId: string, body: UpdateMainItem) =>
        client.sendJson(
          'PATCH',
          `${dimensionUrl(dimensionId)}/members/${encodeURIComponent(itemId)}`,
          body,
          MutatedSchema,
        ),
      deleteMainItem: (dimensionId: string, itemId: string) =>
        client.sendJson(
          'DELETE',
          `${dimensionUrl(dimensionId)}/members/${encodeURIComponent(itemId)}`,
          undefined,
          MutatedSchema,
        ),
      /** A measure on the attribute model has no editable levels (D28). */
      createAttributeMeasure: (body: CreateAttributeMeasure) =>
        client.postJson('/api/admin/measures', body, MutatedSchema),
      updateAttributeMeasure: (id: string, body: UpdateAttributeMeasure) =>
        client.sendJson(
          'PATCH',
          `/api/admin/measures/${encodeURIComponent(id)}`,
          body,
          MutatedSchema,
        ),
      /** A worksheet on the attribute model: `rows` in nesting order and one row depth (D28). */
      createAttributeWorksheet: (body: CreateAttributeWorksheet) =>
        client.postJson('/api/admin/worksheets', body, MutatedSchema),
      updateAttributeWorksheet: (id: string, body: UpdateAttributeWorksheet) =>
        client.sendJson(
          'PATCH',
          `/api/admin/worksheets/${encodeURIComponent(id)}`,
          body,
          MutatedSchema,
        ),
      /** `POST /admin/imports` (§8.1): creates the job and a presigned upload target. */
      createImport: (body: CreateImportBody) =>
        client.postJson('/api/admin/imports', body, UploadTargetSchema),
      /** `GET /admin/imports/:id`: status and validation report. */
      importJob: (id: string, signal?: AbortSignal) =>
        client.get(`/api/admin/imports/${encodeURIComponent(id)}`, ImportJobSchema, signal),
      /** PUTs the CSV to the presigned URL; the upload itself starts the import. */
      uploadImport: (uploadUrl: string, file: Blob) => client.putRaw(uploadUrl, file),
    },
    /** `GET /versions` (§8.1), for staleness checks. */
    versions: (scenarioId: string, signal?: AbortSignal) =>
      client.get(
        `/api/versions?scenarioId=${encodeURIComponent(scenarioId)}`,
        VersionsSchema,
        signal,
      ),
  };
}

export type Endpoints = ReturnType<typeof createEndpoints>;
