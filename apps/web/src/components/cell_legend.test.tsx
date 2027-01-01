import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { CellLegend } from './cell_legend';

describe('CellLegend', () => {
  it('lists every glyph with a shape and a meaning', async () => {
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <CellLegend />
      </TooltipProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Cell legend' }));
    const legend = await screen.findByRole('dialog', { name: 'Cell legend' });
    for (const name of [
      'Overridden',
      'Partly overridden',
      'Held',
      'Partly held',
      'Locked',
      'Rejected',
    ]) {
      expect(within(legend).getByText(name)).toBeInTheDocument();
    }
    const glyphs = [...legend.querySelectorAll('[data-glyph]')].map((glyph) => [
      glyph.getAttribute('data-glyph'),
      glyph.getAttribute('data-coverage'),
    ]);
    expect(glyphs).toEqual([
      ['override', 'all'],
      ['override', 'some'],
      ['hold', 'all'],
      ['hold', 'some'],
    ]);
  });
});
