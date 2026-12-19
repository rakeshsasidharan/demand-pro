import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { CenteredPage, LegalLinks, StatusCard } from '../components/status_card';
import { Spinner } from '@/components/ui/spinner';
import { WakeUpTimeoutError, waitUntilAwake, type WakeUpOptions } from './wake_up';

type GateState =
  | { phase: 'checking' }
  | { phase: 'waking' }
  | { phase: 'ready' }
  | { phase: 'failed'; error: unknown };

export interface HealthGateProps {
  children: ReactNode;
  /** Timing overrides, for tests. */
  timing?: Pick<WakeUpOptions, 'sleep' | 'now' | 'timeoutMs' | 'firstDelayMs' | 'maxDelayMs'>;
}

/**
 * Shows the app once the backend answers `GET /api/health` with `ok`. While Aurora resumes or
 * the Lambda starts it shows "Waking up DemandPro…" and checks again with backoff for up to
 * 60 s, then an error with Retry (tech spec §15.3).
 */
export function HealthGate({ children, timing }: HealthGateProps) {
  const endpoints = useEndpoints();
  const [state, setState] = useState<GateState>({ phase: 'checking' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    waitUntilAwake({
      ...timing,
      check: (signal) => endpoints.health(signal),
      signal: controller.signal,
      onWaiting: () => setState({ phase: 'waking' }),
    }).then(
      () => setState({ phase: 'ready' }),
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setState({ phase: 'failed', error });
        }
      },
    );
    return () => controller.abort();
    // `timing` is a test hook and is read once per attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoints, attempt]);

  const retry = useCallback(() => {
    setState({ phase: 'checking' });
    setAttempt((count) => count + 1);
  }, []);

  switch (state.phase) {
    case 'ready':
      return <>{children}</>;
    case 'checking':
      return <PageSkeleton label="Connecting to DemandPro" shape="centered" />;
    case 'waking':
      return (
        <CenteredPage fullScreen>
          <StatusCard
            mark={<Spinner aria-label="Waking up" className="size-8 text-primary" />}
            title="Waking up DemandPro…"
            description="The database was asleep to save cost. This usually takes about 20 seconds; the page continues by itself."
            aria-live="polite"
          />
          <LegalLinks />
        </CenteredPage>
      );
    case 'failed':
      return (
        <ErrorPage
          title={
            state.error instanceof WakeUpTimeoutError
              ? 'DemandPro is taking too long to wake up'
              : 'DemandPro could not be reached'
          }
          error={state.error}
          onRetry={retry}
          layout="page"
        />
      );
  }
}
