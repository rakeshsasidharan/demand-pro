import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../app';
import { ApiClient } from '../api/api_client';
import { CONTACT_EMAIL, LEGAL_DOCUMENTS } from '../legal/legal_content';

/** A fetch that fails the test if anything is requested. */
function forbiddenFetch() {
  const fetchImpl = vi.fn(() => Promise.reject(new Error('no network call is allowed')));
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls: fetchImpl };
}

function renderPublic(route: string) {
  const { fetchImpl, calls } = forbiddenFetch();
  const client = new ApiClient({ fetch: fetchImpl });
  render(
    <MemoryRouter initialEntries={[route]}>
      <App client={client} />
    </MemoryRouter>,
  );
  return calls;
}

describe('public legal pages', () => {
  it.each([
    ['/terms', 'Terms of Service'],
    ['/privacy', 'Privacy Policy'],
  ])('%s renders signed out with no network call', async (route, title) => {
    const calls = renderPublic(route);
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    expect(screen.getByText(/Last updated:/)).toHaveTextContent(
      LEGAL_DOCUMENTS[route === '/terms' ? 'terms' : 'privacy'].lastUpdated,
    );
    expect(screen.queryByRole('navigation', { name: 'Primary' })).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(calls).not.toHaveBeenCalled();
  });

  it('renders the document headings, a contents list and a footer with the other page and contact', async () => {
    renderPublic('/privacy');
    await screen.findByRole('heading', { level: 1, name: 'Privacy Policy' });
    expect(screen.getByRole('heading', { level: 2, name: 'Cookies' })).toBeInTheDocument();
    const contents = screen.getByRole('navigation', { name: 'Contents' });
    expect(within(contents).getByRole('link', { name: 'Cookies' })).toHaveAttribute(
      'href',
      '#cookies',
    );
    expect(
      within(screen.getByRole('contentinfo')).getByRole('link', { name: 'Terms of Service' }),
    ).toHaveAttribute('href', '/terms');
    expect(
      within(screen.getByRole('contentinfo')).getByRole('link', { name: CONTACT_EMAIL }),
    ).toHaveAttribute('href', `mailto:${CONTACT_EMAIL}`);
    expect(screen.getByRole('link', { name: 'DemandPro home' })).toHaveAttribute('href', '/');
  });

  it('the terms footer links to the privacy policy', async () => {
    renderPublic('/terms');
    await screen.findByRole('heading', { level: 1, name: 'Terms of Service' });
    expect(
      within(screen.getByRole('contentinfo')).getByRole('link', { name: 'Privacy Policy' }),
    ).toHaveAttribute('href', '/privacy');
  });
});

describe('signed-out page', () => {
  it('has the Google button and both legal links, with no network call', async () => {
    const calls = renderPublic('/signed-out');
    expect(await screen.findByRole('link', { name: 'Sign in with Google' })).toHaveAttribute(
      'href',
      '/auth/login',
    );
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
    expect(calls).not.toHaveBeenCalled();
  });
});
