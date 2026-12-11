import { ApiError } from '../api/api_error';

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
    <div role="alert" className="error-page">
      <h2>{title}</h2>
      <p>{describeError(error)}</p>
      <button type="button" onClick={onRetry} disabled={retrying}>
        {retrying ? 'Retrying…' : 'Retry'}
      </button>
    </div>
  );
}
