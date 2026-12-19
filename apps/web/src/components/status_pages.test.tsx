import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { LinkCard } from './link_card';
import { CenteredPage, LegalLinks, ProductMark, StatusCard } from './status_card';
import { ItemGroup } from '@/components/ui/item';
import { TooltipProvider } from '@/components/ui/tooltip';

describe('StatusCard', () => {
  it('shows the mark, the page title as the h1, one sentence and the action', () => {
    render(
      <StatusCard title="Page not found" description="It has moved.">
        <button type="button">Back</button>
      </StatusCard>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
    expect(screen.getByText('It has moved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();
    expect(document.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  it('has no content area without an action, and takes a custom mark', () => {
    render(<StatusCard title="Waking up" mark={<span data-testid="mark" />} />);
    expect(screen.getByTestId('mark')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="card-content"]')).toBeNull();
    expect(document.querySelector('[data-slot="card-description"]')).toBeNull();
  });

  it('is at most max-w-sm wide', () => {
    render(<StatusCard title="Sign in" />);
    expect(document.querySelector('[data-slot="card"]')).toHaveClass('w-full', 'max-w-sm');
  });
});

describe('CenteredPage', () => {
  it('fills the window outside the shell and only pads inside it', () => {
    const { rerender } = render(
      <CenteredPage fullScreen>
        <p>content</p>
      </CenteredPage>,
    );
    expect(document.querySelector('[data-slot="centered-page"]')).toHaveClass('min-h-svh');
    rerender(
      <CenteredPage>
        <p>content</p>
      </CenteredPage>,
    );
    expect(document.querySelector('[data-slot="centered-page"]')).not.toHaveClass('min-h-svh');
  });
});

describe('LegalLinks', () => {
  it('links the Terms and the Privacy Policy as plain links', () => {
    render(<LegalLinks />);
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute(
      'href',
      '/terms',
    );
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute(
      'href',
      '/privacy',
    );
  });

  it('can phrase the links as an agreement, for the sign-in page', () => {
    render(<LegalLinks agreement />);
    expect(screen.getByText(/By signing in you agree to the/)).toBeInTheDocument();
  });
});

describe('ProductMark', () => {
  it('is decorative', () => {
    const { container } = render(<ProductMark />);
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('LinkCard', () => {
  const view = (props: Partial<Parameters<typeof LinkCard>[0]> = {}) =>
    render(
      <MemoryRouter>
        <TooltipProvider>
          <ItemGroup aria-label="Cards">
            <LinkCard to="/worksheets/7" title="Demand review" {...props} />
          </ItemGroup>
        </TooltipProvider>
      </MemoryRouter>,
    );

  it('is one list item with one link: the title, which leads to the page', () => {
    view({ description: 'Demand · 2 measures', badge: <span>6</span>, footer: 'Not opened yet' });
    const item = screen.getByRole('listitem');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Demand review' })).toHaveAttribute(
      'href',
      '/worksheets/7',
    );
    expect(item).toHaveTextContent('Demand · 2 measures');
    expect(item).toHaveTextContent('6');
    expect(item).toHaveTextContent('Not opened yet');
  });

  it('stretches the link over the whole card and truncates a long title', () => {
    view({ title: 'A worksheet with a name too long for the card to show in one line' });
    const link = screen.getByRole('link');
    expect(link).toHaveClass('truncate', 'after:absolute', 'after:inset-0');
    expect(screen.getByRole('listitem')).toHaveClass('relative');
  });

  describe('tooltip', () => {
    afterEach(() => {
      // Restore the jsdom defaults, which have no layout.
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
      Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
    });
    const layout = (scroll: number, client: number) => {
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
        configurable: true,
        get: () => scroll,
      });
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get: () => client,
      });
    };

    it('shows the whole title when it is cut off', async () => {
      layout(240, 120);
      const user = userEvent.setup();
      view();
      await user.hover(screen.getByRole('link', { name: 'Demand review' }));
      expect(await screen.findByRole('tooltip')).toHaveTextContent('Demand review');
    });

    it('stays quiet when the title fits', async () => {
      layout(120, 120);
      const user = userEvent.setup();
      view();
      await user.hover(screen.getByRole('link', { name: 'Demand review' }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });
  });

  it('leaves out the parts it is not given', () => {
    view();
    expect(document.querySelector('[data-slot="card-description"]')).toBeNull();
    expect(document.querySelector('[data-slot="card-action"]')).toBeNull();
    expect(document.querySelector('[data-slot="card-footer"]')).toBeNull();
  });
});
