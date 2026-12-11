import { createContext, use, useMemo, type ReactNode } from 'react';
import { ApiClient } from './api_client';
import { createEndpoints, type Endpoints } from './endpoints';

const EndpointsContext = createContext<Endpoints | undefined>(undefined);

export function ApiProvider({ client, children }: { client: ApiClient; children: ReactNode }) {
  const endpoints = useMemo(() => createEndpoints(client), [client]);
  return <EndpointsContext value={endpoints}>{children}</EndpointsContext>;
}

export function useEndpoints(): Endpoints {
  const endpoints = use(EndpointsContext);
  if (endpoints === undefined) {
    throw new Error('useEndpoints must be used inside an ApiProvider');
  }
  return endpoints;
}
