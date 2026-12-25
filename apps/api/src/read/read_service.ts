import type {
  IntersectionsResponse,
  MembersResponse,
  ModelResponse,
  Versions,
  Worksheet,
  WorksheetsResponse,
} from '@demandpro/domain';

/**
 * What the read routes call. `atVersion` is the model version the route just read for its ETag:
 * a service over the model document serves that version without reading the head again, and
 * the PostgreSQL service reads its own snapshot.
 */
export interface ReadModelService {
  /** The current model version: a cheap read used to answer conditional requests. */
  currentModelVersion(): Promise<number>;
  getModel(atVersion?: number): Promise<ModelResponse>;
  getMembers(dimensionId: string, atVersion?: number): Promise<MembersResponse>;
  getIntersections(cubeId: string, atVersion?: number): Promise<IntersectionsResponse>;
  listWorksheets(
    atVersion?: number,
  ): Promise<{ modelVersion: number; worksheets: WorksheetsResponse }>;
  getWorksheet(
    id: string,
    atVersion?: number,
  ): Promise<{ modelVersion: number; worksheet: Worksheet }>;
  /** `{ model, scenario }` versions, for staleness checks. */
  getVersions(scenarioId: string): Promise<Versions>;
}
