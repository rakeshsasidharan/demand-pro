import { useQuery } from '@tanstack/react-query';
import { useEndpoints } from '../api/api_context';
import { MODEL_KEY, membersKey } from './use_admin_mutation';

/**
 * The model as the admin pages read it, in the format of the head model (tech spec §8.1): the
 * attribute payload with `format: 2`, or the tree payload of a model that is not converted yet
 * (§4.6), which the pages answer with a notice. It lives under {@link MODEL_KEY}, so
 * every admin change that refreshes the model refreshes it too.
 */
export const ADMIN_MODEL_KEY = [...MODEL_KEY, 'admin'] as const;
/** The worksheet definitions in either format; refreshed with every `['worksheets']` query. */
export const ADMIN_WORKSHEETS_KEY = ['worksheets', 'admin'] as const;
/** The main items of a standard dimension on the attribute model, under its members key. */
export const attributeMembersKey = (dimensionId: string) =>
  [...membersKey(dimensionId), 'attribute'] as const;

export function useAdminModel() {
  const endpoints = useEndpoints();
  return useQuery({
    queryKey: ADMIN_MODEL_KEY,
    queryFn: ({ signal }) => endpoints.anyModel(signal),
  });
}

export function useAdminWorksheets() {
  const endpoints = useEndpoints();
  return useQuery({
    queryKey: ADMIN_WORKSHEETS_KEY,
    queryFn: ({ signal }) => endpoints.anyWorksheets(signal),
  });
}

export function useAttributeMembers(dimensionId: string, enabled = true) {
  const endpoints = useEndpoints();
  return useQuery({
    queryKey: attributeMembersKey(dimensionId),
    queryFn: ({ signal }) => endpoints.attributeMembers(dimensionId, signal),
    enabled,
  });
}
