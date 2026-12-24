import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { KEYBOARD_MAP } from '../worksheet/keyboard_navigation';
import { KeyboardHelp } from './keyboard_help';

function mount() {
  render(
    <TooltipProvider>
      <KeyboardHelp />
    </TooltipProvider>,
  );
  return userEvent.setup();
}

describe('KeyboardHelp', () => {
  it('opens the keyboard map from a labelled toolbar button', async () => {
    const user = mount();
    await user.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    for (const section of KEYBOARD_MAP) {
      const region = within(dialog).getByRole('region', { name: section.title });
      for (const entry of section.entries) {
        expect(within(region).getByText(entry.action)).toBeInTheDocument();
      }
    }
  });

  it('shows every key of a combination, and each alternative', async () => {
    const user = mount();
    await user.click(screen.getByRole('button', { name: 'Keyboard shortcuts' }));
    const dialog = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    const period = within(dialog).getByText('Expand or collapse the period');
    const keys = period.previousElementSibling as HTMLElement;
    expect([...keys.querySelectorAll('[data-slot="kbd"]')].map((key) => key.textContent)).toEqual([
      'Alt',
      '→',
      'Alt',
      '←',
    ]);
  });

  it('closes with Escape and gives the keyboard back to its button', async () => {
    const user = mount();
    const button = screen.getByRole('button', { name: 'Keyboard shortcuts' });
    await user.click(button);
    await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });
});
