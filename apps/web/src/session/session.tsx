import type { SessionUser } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { createContext, use, type ReactNode } from 'react';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';

const SessionContext = createContext<SessionUser | undefined>(undefined);

export const SESSION_QUERY_KEY = ['session'] as const;

/** Loads the signed-in user before anything else renders, so every screen can rely on the role. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: SESSION_QUERY_KEY,
    queryFn: ({ signal }) => endpoints.session(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading your session" shape="centered" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="We could not sign you in"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
        layout="page"
      />
    );
  }
  return <SessionContext value={query.data}>{children}</SessionContext>;
}

export function useSession(): SessionUser {
  const session = use(SessionContext);
  if (session === undefined) {
    throw new Error('useSession must be used inside a SessionProvider');
  }
  return session;
}

export function useIsAdmin(): boolean {
  return useSession().role === 'admin';
}
