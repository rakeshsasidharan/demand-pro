import {
  CellQueryResultSchema,
  SessionUserSchema,
  VersionsSchema,
  WorksheetSchema,
  type CellQuery,
} from '@demandpro/domain';
import { z } from 'zod';
import type { ApiClient } from './api_client';

const WorksheetListSchema = z.array(WorksheetSchema);

/** Typed calls for the endpoints of tech spec §8.1 that the app shell uses. */
export function createEndpoints(client: ApiClient) {
  return {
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
