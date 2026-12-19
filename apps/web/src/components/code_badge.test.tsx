import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { CodeBadge } from './code_badge';

describe('CodeBadge', () => {
  it('shows the code in a monospaced outline badge that truncates', () => {
    render(
      <TooltipProvider>
        <CodeBadge code="CUSTOMER_SEGMENT_EUROPE" />
      </TooltipProvider>,
    );
    const text = screen.getByText('CUSTOMER_SEGMENT_EUROPE');
    expect(text).toHaveClass('truncate');
    expect(text.parentElement).toHaveAttribute('data-variant', 'outline');
    expect(text.parentElement).toHaveClass('font-mono', 'max-w-40');
  });

  it('gives the whole code in a tooltip', async () => {
    render(
      <TooltipProvider>
        <CodeBadge code="CUSTOMER_SEGMENT_EUROPE" />
      </TooltipProvider>,
    );
    await userEvent.setup().hover(screen.getByText('CUSTOMER_SEGMENT_EUROPE'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('CUSTOMER_SEGMENT_EUROPE');
  });
});
