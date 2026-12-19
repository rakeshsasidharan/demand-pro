import { QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { App } from '../app';
import { ApiClient } from '../api/api_client';
import { createEndpoints } from '../api/endpoints';
import { ADMIN, createFetch, json, renderApp } from '../test_utils';

describe('endpoints.health', () => {
  const ask = async (response: Response | (() => Promise<Response>)) => {
    const client = new ApiClient({
      fetch: (async () =>
        typeof response === 'function' ? response() : response.clone()) as typeof fetch,
    });
    return createEndpoints(client).health();
  };

  it('is ok on 200', async () => {
    await expect(ask(json({ status: 'ok' }))).resolves.toBe('ok');
  });

  it.each([502, 503, 504])('is resuming on %i', async (status) => {
    await expect(ask(json({ status: 'resuming' }, status))).resolves.toBe('resuming');
  });

  it('is resuming when the connection is dropped', async () => {
    await expect(
      ask(async () => {
        throw new TypeError('Failed to fetch');
      }),
    ).resolves.toBe('resuming');
  });

  it('throws for real errors such as 500', async () => {
    await expect(
      ask(json({ error: { code: 'internal_error', message: 'boom' } }, 500)),
    ).rejects.toMatchObject({
      status: 500,
    });
  });
});

describe('HealthGate', () => {
  /** A fetch that answers /api/health from a queue and everything else like the shell tests do. */
  function app(health: Array<Response | 'network'>) {
    const queue = [...health];
    const { fetchImpl, calls } = createFetch({
      'GET /api/health': () => {
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next === 'network') {
          throw new TypeError('Failed to fetch');
        }
        return (next as Response).clone();
      },
      'GET /api/me': json(ADMIN),
      'GET /api/worksheets': json([]),
    });
    const client = new ApiClient({ fetch: fetchImpl });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return { client, queryClient, calls };
  }

  it('shows the app straight away when the backend is healthy', async () => {
    const { calls } = renderApp({
      routes: { 'GET /api/me': json(ADMIN), 'GET /api/worksheets': json([]) },
    });
    await waitFor(() => expect(screen.queryByText(/Waking up DemandPro/)).toBeNull());
    expect(calls[0]?.key).toBe('GET /api/health');
    expect(await screen.findByRole('heading', { name: /worksheets/i })).toBeInTheDocument();
  });

  it('shows the waking-up screen while resuming, then the app', async () => {
    const { client, queryClient } = app([
      json({ status: 'resuming' }, 503),
      'network',
      json({ status: 'ok' }),
    ]);
    render(
      <MemoryRouter>
        <App client={client} queryClient={queryClient} />
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Waking up DemandPro…' }),
    ).toBeInTheDocument();
    // A centred card with a spinner and the legal links under it (UI spec §10.10).
    expect(screen.getByRole('status', { name: 'Waking up' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    // The checks back off 1 s, then 2 s; the third answers ok.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_300));
    });
    expect(
      await screen.findByRole('heading', { name: /worksheets/i }, { timeout: 3000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Waking up DemandPro/)).toBeNull();
  }, 15_000);

  it('shows an error with Retry for a real failure, and Retry checks again', async () => {
    const user = userEvent.setup();
    const { client, queryClient, calls } = app([
      json({ error: { code: 'internal_error', message: 'The server had a problem.' } }, 500),
      json({ status: 'ok' }),
    ]);
    render(
      <MemoryRouter>
        <App client={client} queryClient={queryClient} />
      </MemoryRouter>,
    );
    expect(
      await screen.findByRole('heading', { level: 1, name: 'DemandPro could not be reached' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('The server had a problem.');
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: /worksheets/i })).toBeInTheDocument();
    // Two checks by the gate, then one more for the environment badge in the sidebar.
    expect(calls.filter((c) => c.key === 'GET /api/health')).toHaveLength(3);
  });
});
