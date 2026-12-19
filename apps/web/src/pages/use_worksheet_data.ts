import type {
  IntersectionsResponse,
  MembersResponse,
  ModelResponse,
  Worksheet,
} from '@demandpro/domain';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useEndpoints } from '../api/api_context';
import { worksheetDataNeeds } from '../worksheet/runtime';

export interface WorksheetData {
  readonly model: ModelResponse;
  readonly members: ReadonlyMap<string, MembersResponse>;
  readonly intersections: ReadonlyMap<string, IntersectionsResponse>;
}

export type WorksheetDataState =
  | { status: 'loading' }
  | { status: 'error'; error: unknown; retry: () => void; retrying: boolean }
  | { status: 'ready'; data: WorksheetData };

/**
 * Loads what a worksheet needs (model, members, intersections) through TanStack Query. Members
 * and intersections are keyed by the model version, so a new version loads them again. Cells are
 * not loaded here; the runtime's cell cache fetches them.
 */
export function useWorksheetData(worksheet: Worksheet): WorksheetDataState {
  const endpoints = useEndpoints();
  const modelQuery = useQuery({
    queryKey: ['model'],
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  const model = modelQuery.data;
  const needs = useMemo(
    () =>
      model === undefined
        ? { dimensionIds: [], cubeIds: [] }
        : worksheetDataNeeds(worksheet, model),
    [worksheet, model],
  );
  const memberQueries = useQueries({
    queries: needs.dimensionIds.map((dimensionId) => ({
      queryKey: ['members', dimensionId, model?.modelVersion],
      queryFn: ({ signal }: { signal: AbortSignal }) => endpoints.members(dimensionId, signal),
    })),
  });
  const intersectionQueries = useQueries({
    queries: needs.cubeIds.map((cubeId) => ({
      queryKey: ['intersections', cubeId, model?.modelVersion],
      queryFn: ({ signal }: { signal: AbortSignal }) => endpoints.intersections(cubeId, signal),
    })),
  });

  const all = [modelQuery, ...memberQueries, ...intersectionQueries];
  const failed = all.find((query) => query.isError);
  if (failed !== undefined) {
    return {
      status: 'error',
      error: failed.error,
      retry: () => void Promise.all(all.filter((query) => query.isError).map((q) => q.refetch())),
      retrying: all.some((query) => query.isFetching),
    };
  }
  if (model === undefined || !all.every((query) => query.isSuccess)) {
    return { status: 'loading' };
  }
  return {
    status: 'ready',
    data: {
      model,
      members: new Map(
        memberQueries.flatMap((q) => (q.data ? [[q.data.dimensionId, q.data]] : [])),
      ),
      intersections: new Map(
        intersectionQueries.flatMap((q) => (q.data ? [[q.data.cubeId, q.data]] : [])),
      ),
    },
  };
}
