import {
  CellQueryResultSchema,
  SessionUserSchema,
  VersionsSchema,
  WorksheetSchema,
  type CellQuery,
} from '@demandpro/domain';
import { z } from 'zod';
import type { ApiClient } from './api_client';
import { ApiError } from './api_error';
import type { HealthStatus } from '../health/wake_up';

const WorksheetListSchema = z.array(WorksheetSchema);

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
    session: (signal?: AbortSignal) => client.get('/api/me', SessionUserSchema, signal),
    worksheets: (signal?: AbortSignal) =>
      client.get('/api/worksheets', WorksheetListSchema, signal),
    worksheet: (id: string, signal?: AbortSignal) =>
      client.get(`/api/worksheets/${encodeURIComponent(id)}`, WorksheetSchema, signal),
    /** `POST /cells/query` (§8.3). */
    cellsQuery: (query: CellQuery) =>
      client.postJson('/api/cells/query', query, CellQueryResultSchema),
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
