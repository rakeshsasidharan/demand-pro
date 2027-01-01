import {
  isAttributeModelResponse,
  type AttributeIntersectionsResponse,
  type AttributeMembersPayload,
  type AttributeModelResponse,
  type AttributeWorksheet,
  type MembersResponse,
} from '@demandpro/domain';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useEndpoints } from '../api/api_context';
import { worksheetDataNeeds } from '../worksheet/runtime';

/** The query key of `GET /model` read in either format. */
export const ANY_MODEL_KEY = ['model', 'any'] as const;

export interface WorksheetData {
  readonly model: AttributeModelResponse;
  readonly members: ReadonlyMap<string, AttributeMembersPayload>;
  readonly time: MembersResponse;
  readonly intersections: ReadonlyMap<string, AttributeIntersectionsResponse>;
}

export type WorksheetDataState =
  | { status: 'loading' }
  | { status: 'error'; error: unknown; retry: () => void; retrying: boolean }
  /** The head model is still in the tree format: it must be converted first (tech spec §4.6). */
  | { status: 'not_converted' }
  | { status: 'ready'; data: WorksheetData };

/**
 * Loads what a worksheet needs (model, main items, time members, intersections) through TanStack
 * Query. Members and intersections are keyed by the model version, so a new version loads them
 * again. Cells are not loaded here; the runtime's cell cache fetches them.
 */
export function useWorksheetData(worksheet: AttributeWorksheet): WorksheetDataState {
  const endpoints = useEndpoints();
  const modelQuery = useQuery({
    queryKey: ANY_MODEL_KEY,
    queryFn: ({ signal }) => endpoints.anyModel(signal),
  });
  const model =
    modelQuery.data !== undefined && isAttributeModelResponse(modelQuery.data)
      ? modelQuery.data
      : undefined;
  const needs = useMemo(
    () =>
      model === undefined
        ? { dimensionIds: [], cubeIds: [], timeId: undefined }
        : worksheetDataNeeds(worksheet, model),
    [worksheet, model],
  );
  const memberQueries = useQueries({
    queries: needs.dimensionIds.map((dimensionId) => ({
      queryKey: ['members', 'attribute', dimensionId, model?.modelVersion],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        endpoints.attribute.members(dimensionId, signal),
    })),
  });
  const timeQuery = useQuery({
    queryKey: ['members', needs.timeId, model?.modelVersion],
    queryFn: ({ signal }) => endpoints.members(needs.timeId ?? '', signal),
    enabled: needs.timeId !== undefined,
  });
  const intersectionQueries = useQueries({
    queries: needs.cubeIds.map((cubeId) => ({
      queryKey: ['intersections', 'attribute', cubeId, model?.modelVersion],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        endpoints.attribute.intersections(cubeId, signal),
    })),
  });

  if (modelQuery.data !== undefined && model === undefined) {
    return { status: 'not_converted' };
  }
  if (model !== undefined && needs.timeId === undefined) {
    return {
      status: 'error',
      error: new Error('The model has no time dimension.'),
      retry: () => void modelQuery.refetch(),
      retrying: modelQuery.isFetching,
    };
  }
  const all = [modelQuery, timeQuery, ...memberQueries, ...intersectionQueries];
  const failed = all.find((query) => query.isError);
  if (failed !== undefined) {
    return {
      status: 'error',
      error: failed.error,
      retry: () => void Promise.all(all.filter((query) => query.isError).map((q) => q.refetch())),
      retrying: all.some((query) => query.isFetching),
    };
  }
  if (
    model === undefined ||
    timeQuery.data === undefined ||
    !all.every((query) => query.isSuccess)
  ) {
    return { status: 'loading' };
  }
  return {
    status: 'ready',
    data: {
      model,
      members: new Map(
        memberQueries.flatMap((q) => (q.data ? [[q.data.dimensionId, q.data]] : [])),
      ),
      time: timeQuery.data,
      intersections: new Map(
        intersectionQueries.flatMap((q) => (q.data ? [[q.data.cubeId, q.data]] : [])),
      ),
    },
  };
}
