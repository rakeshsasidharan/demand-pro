import { CircleAlert } from 'lucide-react';
import { ApiError } from '../api/api_error';
import { CenteredPage, LegalLinks, StatusCard } from './status_card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

export interface ErrorPageProps {
  title?: string;
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
  /**
   * `inline` (default): an `Alert` in the page body, for a page or section that cannot load
   * (UI spec §10.8). `page`: a centred `Card` that fills the window, for errors outside the
   * shell: the session, the health gate and the error boundary (UI spec §10.10).
   */
  layout?: 'inline' | 'page';
}

/** What to tell the user: the server's own message for API errors, a generic one otherwise. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  return 'Something unexpected went wrong.';
}

/** The Retry button; while it retries it is disabled and says so. */
function RetryButton({ onRetry, retrying }: { onRetry: () => void; retrying: boolean }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
      {retrying ? <Spinner aria-hidden="true" /> : null}
      {retrying ? 'Retrying…' : 'Retry'}
    </Button>
  );
}

/** The error with Retry (tech spec §10.5, UI spec §10.8 and §10.10). */
export function ErrorPage({
  title = 'Something went wrong',
  error,
  onRetry,
  retrying = false,
  layout = 'inline',
}: ErrorPageProps) {
  if (layout === 'page') {
    return (
      <CenteredPage fullScreen>
        <StatusCard
          mark={<CircleAlert aria-hidden="true" className="size-8 text-destructive" />}
          title={title}
        >
          <Alert variant="destructive">
            <AlertDescription>{describeError(error)}</AlertDescription>
          </Alert>
          <Button type="button" onClick={onRetry} disabled={retrying}>
            {retrying ? <Spinner aria-hidden="true" /> : null}
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        </StatusCard>
        <LegalLinks />
      </CenteredPage>
    );
  }
  return (
    <Alert variant="destructive" className="max-w-xl">
      <CircleAlert aria-hidden="true" />
      <AlertTitle role="heading" aria-level={2}>
        {title}
      </AlertTitle>
      <AlertDescription>
        <p>{describeError(error)}</p>
        <RetryButton onRetry={onRetry} retrying={retrying} />
      </AlertDescription>
    </Alert>
  );
}
