import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/api_error';
import { ErrorBoundary } from './error_boundary';
import { describeError, ErrorPage } from './error_page';
import { PageSkeleton } from './page_skeleton';

/** Fails while `shouldExplode.value` is set; read at render time so a retry sees the change. */
const shouldExplode = { value: false };

function Bomb() {
  if (shouldExplode.value) {
    throw new Error('render failed');
  }
  return <p>All good</p>;
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    // React logs caught render errors; keep the test output readable.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders its children when nothing fails', () => {
    render(
      <ErrorBoundary>
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByText('All good')).toBeInTheDocument();
  });

  it('shows a full-page error with Retry, reports the error, and recovers on Retry', async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    shouldExplode.value = true;
    render(
      <ErrorBoundary onError={onError}>
        <Bomb />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Something went wrong' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Something unexpected went wrong.');
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('render failed');
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'render failed' }),
      expect.anything(),
    );
    shouldExplode.value = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByText('All good')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('ErrorPage', () => {
  it('is an alert in the page body by default and a centred card on request', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const { rerender } = render(
      <ErrorPage title="Nope" error={new ApiError(500, 'x', 'Server said no')} onRetry={onRetry} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Nope');
    expect(screen.getByRole('heading', { level: 2, name: 'Nope' })).toBeVisible();
    expect(document.querySelector('[data-slot="centered-page"]')).toBeNull();
    rerender(
      <ErrorPage
        title="Nope"
        error={new ApiError(500, 'x', 'Server said no')}
        onRetry={onRetry}
        layout="page"
      />,
    );
    expect(document.querySelector('[data-slot="centered-page"]')).not.toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Nope' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('Server said no');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows the server message of an ApiError and calls onRetry', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    render(
      <ErrorPage title="Nope" error={new ApiError(500, 'x', 'Server said no')} onRetry={onRetry} />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Server said no');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables Retry while retrying', () => {
    render(<ErrorPage error={new Error('x')} onRetry={() => undefined} retrying />);
    expect(screen.getByRole('button', { name: 'Retrying…' })).toBeDisabled();
  });

  it('never exposes the message of an unknown error', () => {
    expect(describeError(new Error('stack trace internals'))).toBe(
      'Something unexpected went wrong.',
    );
  });
});

describe('PageSkeleton', () => {
  it.each(['text', 'table', 'cards', 'form', 'detail', 'centered'] as const)(
    'announces the %s shape as busy and hides the decorative blocks',
    (shape) => {
      render(<PageSkeleton label="Loading things" shape={shape} />);
      expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByText('Loading things…')).toBeInTheDocument();
      expect(document.querySelector('[aria-hidden="true"] [data-slot="skeleton"]')).not.toBeNull();
    },
  );

  it('shapes the cards skeleton as the grid of cards it stands in for', () => {
    render(<PageSkeleton label="Loading worksheets" shape="cards" />);
    expect(document.querySelectorAll('[data-slot="card"]')).toHaveLength(6);
  });

  it('is a polite, busy status region with a text alternative', () => {
    render(<PageSkeleton label="Loading things" />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveTextContent('Loading things…');
  });
});
