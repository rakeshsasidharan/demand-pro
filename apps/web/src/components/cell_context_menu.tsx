import {
  ClipboardPaste,
  Copy,
  History,
  PencilLine,
  Pin,
  PinOff,
  Undo2,
  type LucideIcon,
} from 'lucide-react';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
} from '@/components/ui/context_menu';
import type { CellMenuState } from '../worksheet/cell_editor';
import type { CellMenuAction } from '../worksheet/cell_menu';

interface MenuEntry {
  readonly action: CellMenuAction;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly disabled?: boolean;
  readonly shortcut?: string;
}

/** The entries of the cell menu, in the order of UI spec §5.3, for what the cell allows. */
export function cellMenuEntries(state: CellMenuState): {
  readonly edit: readonly MenuEntry[];
  readonly show: readonly MenuEntry[];
  readonly clipboard: readonly MenuEntry[];
} {
  const edit: MenuEntry[] = [];
  edit.push({
    action: 'edit_with_reason',
    label: 'Edit with reason…',
    icon: PencilLine,
    disabled: !state.editable,
  });
  if (state.clearOverride !== 'hidden') {
    edit.push({
      action: 'clear_override',
      label: 'Clear override',
      icon: Undo2,
      disabled: state.clearOverride === 'disabled',
    });
  }
  if (state.canHold) {
    edit.push({ action: 'hold', label: 'Hold', icon: Pin });
  }
  if (state.canRelease) {
    edit.push({ action: 'release_hold', label: 'Release hold', icon: PinOff });
  }
  return {
    edit,
    show: [{ action: 'history', label: 'Show history…', icon: History }],
    clipboard: [
      { action: 'copy', label: 'Copy', icon: Copy, shortcut: 'Ctrl+C' },
      {
        action: 'paste',
        label: 'Paste',
        icon: ClipboardPaste,
        shortcut: 'Ctrl+V',
        disabled: !state.editable,
      },
    ],
  };
}

export interface CellContextMenuContentProps {
  readonly state: CellMenuState;
  /** The action the user chose; the grid runs it once the menu has closed. */
  onChoose(action: CellMenuAction): void;
  /** Runs as the menu closes: focus goes back to the cell, then the chosen action runs. */
  onClosed(): void;
}

/**
 * The cell context menu (UI spec §5.3) on shadcn `ContextMenu`: Edit with reason, Clear override,
 * Hold or Release hold, Show history, Copy and Paste. Radix gives it arrow-key navigation, Enter
 * and Esc; the grid opens it from the Menu key and Shift+F10 too.
 */
export function CellContextMenuContent({ state, onChoose, onClosed }: CellContextMenuContentProps) {
  const { edit, show, clipboard } = cellMenuEntries(state);
  const renderEntry = (entry: MenuEntry) => (
    <ContextMenuItem
      key={entry.action}
      disabled={entry.disabled === true}
      onSelect={() => onChoose(entry.action)}
    >
      <entry.icon aria-hidden="true" />
      {entry.label}
      {entry.shortcut === undefined ? null : (
        <ContextMenuShortcut>{entry.shortcut}</ContextMenuShortcut>
      )}
    </ContextMenuItem>
  );
  return (
    <ContextMenuContent
      aria-label="Cell actions"
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        onClosed();
      }}
    >
      {edit.map(renderEntry)}
      {edit.length > 0 ? <ContextMenuSeparator /> : null}
      {show.map(renderEntry)}
      <ContextMenuSeparator />
      {clipboard.map(renderEntry)}
    </ContextMenuContent>
  );
}
