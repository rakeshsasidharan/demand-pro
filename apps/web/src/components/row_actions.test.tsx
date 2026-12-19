import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { RowActions } from './row_actions';

function renderActions(onSelect = vi.fn()) {
  render(
    <TooltipProvider>
      <RowActions
        name="Category"
        actions={[
          { label: 'Delete', destructive: true, onSelect: () => onSelect('delete') },
          { label: 'Rename', onSelect: () => onSelect('rename') },
          { label: 'Copy', disabled: true, onSelect: () => onSelect('copy') },
        ]}
      />
    </TooltipProvider>,
  );
  return onSelect;
}

describe('RowActions', () => {
  it('names the button after the row and shows the same words as a tooltip', async () => {
    renderActions();
    const user = userEvent.setup();
    const button = screen.getByRole('button', { name: 'Actions for Category' });
    expect(button).not.toHaveTextContent('Category');
    await user.tab();
    expect(button).toHaveFocus();
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Actions for Category');
  });

  it('opens from the keyboard and lists destructive verbs last, after a separator', async () => {
    renderActions();
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard('{Enter}');
    const menu = await screen.findByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Rename', 'Copy', 'Delete']);
    expect(items[2]).toHaveAttribute('data-variant', 'destructive');
    expect(items[1]).toHaveAttribute('data-disabled');
    expect(within(menu).getByRole('separator')).toBeInTheDocument();
  });

  it('runs the chosen action and returns focus to the button', async () => {
    const onSelect = renderActions();
    const user = userEvent.setup();
    await user.tab();
    await user.keyboard('{Enter}');
    await screen.findByRole('menu');
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledWith('rename');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'Actions for Category' })).toHaveFocus();
  });

  it('hands the action its menu button, for a dialog to return focus to', async () => {
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <RowActions name="Category" actions={[{ label: 'Rename', onSelect }]} />
      </TooltipProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Actions for Category' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    expect(onSelect).toHaveBeenCalledWith(
      screen.getByRole('button', { name: 'Actions for Category' }),
    );
  });

  it('runs the action only after the menu has closed and focus is back on its button', async () => {
    const user = userEvent.setup();
    const menuOpenWhenRun: boolean[] = [];
    render(
      <TooltipProvider>
        <RowActions
          name="Category"
          actions={[
            {
              label: 'Rename',
              onSelect: () =>
                menuOpenWhenRun.push(document.querySelector('[role="menu"]') !== null),
            },
          ]}
        />
      </TooltipProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Actions for Category' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    expect(menuOpenWhenRun).toEqual([false]);
  });

  it('lets an action show an inline editor that takes focus', async () => {
    function Row() {
      const [editing, setEditing] = useState(false);
      return editing ? (
        <input aria-label="Inline name" autoFocus />
      ) : (
        <RowActions
          name="Category"
          actions={[{ label: 'Rename', onSelect: () => setEditing(true) }]}
        />
      );
    }
    const user = userEvent.setup();
    render(
      <TooltipProvider>
        <Row />
      </TooltipProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Actions for Category' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    expect(screen.getByRole('textbox', { name: 'Inline name' })).toHaveFocus();
  });

  it('leaves out the separator when there is no destructive action', async () => {
    render(
      <TooltipProvider>
        <RowActions name="Level" actions={[{ label: 'Rename', onSelect: vi.fn() }]} />
      </TooltipProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Actions for Level' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).queryByRole('separator')).toBeNull();
  });
});
