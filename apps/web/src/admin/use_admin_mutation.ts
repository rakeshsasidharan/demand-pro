import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

export const MODEL_KEY = ['model'] as const;
export const membersKey = (dimensionId: string) => ['members', dimensionId] as const;
/** Worksheet definitions change with the model (a deleted measure or attribute leaves them). */
const WORKSHEET_DEFINITIONS_KEY = ['worksheets'] as const;

/**
 * Runs an admin change and, once it succeeds, refreshes the model and the members of
 * `dimensionId` (when given), because every change bumps `model_version`.
 */
export function useAdminMutation<TVariables>(
  run: (variables: TVariables) => Promise<unknown>,
  options: { dimensionId?: string; onSuccess?: () => void } = {},
): UseMutationResult<unknown, Error, TVariables> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: MODEL_KEY }),
        queryClient.invalidateQueries({ queryKey: WORKSHEET_DEFINITIONS_KEY }),
        options.dimensionId === undefined
          ? Promise.resolve()
          : queryClient.invalidateQueries({ queryKey: membersKey(options.dimensionId) }),
      ]);
      options.onSuccess?.();
    },
  });
}
