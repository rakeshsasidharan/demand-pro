import { CircleAlert } from 'lucide-react';
import { ApiError } from '../api/api_error';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';

export interface ErrorPageProps {
  title?: string;
  error: unknown;
  onRetry: () => void;
  retrying?: boolean;
}

/** What to tell the user: the server's own message for API errors, a generic one otherwise. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  return 'Something unexpected went wrong.';
}

/** The full-page error with Retry (tech spec §10.5). */
export function ErrorPage({
  title = 'Something went wrong',
  error,
  onRetry,
  retrying = false,
}: ErrorPageProps) {
  return (
    <div className="mx-auto my-12 max-w-xl px-4">
      <Alert variant="destructive">
        <CircleAlert aria-hidden="true" />
        <AlertTitle>
          <h2 className="m-0 text-base">{title}</h2>
        </AlertTitle>
        <AlertDescription>
          <p>{describeError(error)}</p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        </AlertDescription>
      </Alert>
    </div>
  );
}
