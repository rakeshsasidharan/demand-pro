import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormFooter } from './form_footer';
import { PageContainer } from './page_container';
import { PageHeader } from './page_header';

describe('PageHeader', () => {
  it('renders the title as the page h1 with badges, description and actions', () => {
    render(
      <PageHeader
        title="Product"
        badges={<Badge variant="outline">PRODUCT</Badge>}
        description="3 levels · 1,240 members"
        actions={<Button>New member</Button>}
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Product' })).toBeInTheDocument();
    expect(screen.getByText('PRODUCT')).toBeInTheDocument();
    expect(screen.getByText('3 levels · 1,240 members')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New member' })).toBeInTheDocument();
  });

  it('leaves out the description and actions when not given', () => {
    const { container } = render(<PageHeader title="Time" />);
    expect(container.querySelector('p')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('PageContainer', () => {
  it.each([
    ['default', 'max-w-5xl'],
    ['narrow', 'max-w-3xl'],
    ['wide', 'max-w-7xl'],
  ] as const)('limits the %s width to %s with page padding and section gaps', (width, max) => {
    render(<PageContainer width={width}>content</PageContainer>);
    expect(screen.getByText('content')).toHaveClass(max, 'gap-6', 'py-6', 'md:px-6');
  });

  it('has no maximum width at full width', () => {
    render(<PageContainer width="full">content</PageContainer>);
    expect(screen.getByText('content').className).not.toMatch(/max-w-/);
  });
});

describe('FormFooter', () => {
  it('puts Cancel before the specific submit verb', async () => {
    const onCancel = vi.fn();
    render(
      <Card>
        <FormFooter submitLabel="Create dimension" onCancel={onCancel} />
      </Card>,
    );
    const user = userEvent.setup();
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['Cancel', 'Create dimension']);
    expect(buttons[1]).toHaveAttribute('type', 'submit');
    await user.click(buttons[0]!);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('disables both buttons and shows a spinner while pending', () => {
    render(<FormFooter submitLabel="Save level" pending onCancel={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const submit = screen.getByRole('button', { name: 'Save level' });
    expect(submit).toBeDisabled();
    expect(submit.querySelector('.animate-spin')).not.toBeNull();
  });

  it('as a sticky bar, says when there are unsaved changes and targets its form', () => {
    render(<FormFooter submitLabel="Save measure" variant="sticky" dirty form="measure-form" />);
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save measure' })).toHaveAttribute(
      'form',
      'measure-form',
    );
  });
});

describe('FormFooter disabled', () => {
  it('disables submit without disabling cancel', () => {
    render(<FormFooter submitLabel="Save configuration" disabled onCancel={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Save configuration' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
  });
});
