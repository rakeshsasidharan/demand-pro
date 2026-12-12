import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiClient } from './api/api_client';
import { ApiProvider } from './api/api_context';
import { createQueryClient } from './api/query_client';
import { AppRoutes } from './app_routes';
import { ErrorBoundary } from './components/error_boundary';
import { HealthGate } from './health/health_gate';
import { Toaster } from '@/components/ui/sonner';
import { SessionProvider } from './session/session';

export interface AppProps {
  /** Injected by tests; the app creates its own otherwise. */
  client?: ApiClient;
  queryClient?: QueryClient;
}

/** Providers and routes. Render it inside a router (`BrowserRouter` in the browser). */
export function App({ client, queryClient }: AppProps) {
  const [apiClient] = useState(() => client ?? new ApiClient());
  const [queries] = useState(() => queryClient ?? createQueryClient());
  return (
    <ErrorBoundary onError={(error) => console.error('Unhandled UI error', error)}>
      <QueryClientProvider client={queries}>
        <ApiProvider client={apiClient}>
          <HealthGate>
            <SessionProvider>
              <AppRoutes />
            </SessionProvider>
          </HealthGate>
          <Toaster />
        </ApiProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}
