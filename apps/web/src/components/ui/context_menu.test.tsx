import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from './context_menu';

function Subject({ onHold }: { readonly onHold: () => void }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger>Cell</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={onHold}>
          Hold <ContextMenuShortcut>H</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled>Clear override</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

describe('ContextMenu', () => {
  it('stays closed until the trigger is right-clicked', () => {
    render(<Subject onHold={vi.fn()} />);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('opens on a right click and runs the chosen item', async () => {
    const user = userEvent.setup();
    const onHold = vi.fn();
    render(<Subject onHold={onHold} />);
    await user.pointer({ keys: '[MouseRight]', target: screen.getByText('Cell') });
    const menu = await screen.findByRole('menu');
    expect(menu).toHaveAttribute('data-slot', 'context-menu-content');
    expect(screen.getByRole('menuitem', { name: 'Clear override' })).toHaveAttribute(
      'data-disabled',
    );
    await user.click(screen.getByRole('menuitem', { name: /Hold/ }));
    expect(onHold).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
