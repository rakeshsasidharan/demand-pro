import { MoreHorizontalIcon } from 'lucide-react';
import { useRef } from 'react';
import type * as React from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown_menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

/** One verb in a row's menu. */
export interface RowAction {
  /** The visible verb, without the row's name ("Rename", "Delete"). */
  readonly label: string;
  /**
   * Runs the action. It receives the `⋯` button, so a dialog the action opens can give focus back
   * to it on close: the menu item that opened the dialog is gone by then.
   */
  readonly onSelect: (trigger: HTMLButtonElement | null) => void;
  readonly icon?: React.ReactNode;
  readonly disabled?: boolean;
  /** Destructive actions are listed last, after a separator, in the destructive style. */
  readonly destructive?: boolean;
}

export interface RowActionsProps {
  /** The row's name, used only in the accessible name and tooltip ("Actions for Category"). */
  readonly name: string;
  readonly actions: readonly RowAction[];
}

/**
 * The `⋯` menu of a list or table row (UI spec §10.4): a ghost icon button named "Actions for
 * <row name>" with a matching tooltip, opening a menu of verbs with destructive items last.
 *
 * The chosen action runs once the menu has closed and focus is back on the `⋯` button, never
 * while the menu still holds focus and hides the page. So a dialog it opens returns focus to the
 * button on close, and an inline editor it shows can take focus with `autoFocus`.
 */
export function RowActions({ name, actions }: RowActionsProps) {
  const label = `Actions for ${name}`;
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<RowAction | undefined>(undefined);
  const regular = actions.filter((action) => action.destructive !== true);
  const destructive = actions.filter((action) => action.destructive === true);
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button ref={trigger} variant="ghost" size="icon-sm" aria-label={label}>
              <MoreHorizontalIcon aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="end"
        onCloseAutoFocus={() => {
          // Runs as the menu unmounts; focus then goes back to the button, before React renders
          // whatever the action opens.
          const action = chosen.current;
          chosen.current = undefined;
          action?.onSelect(trigger.current);
        }}
      >
        {regular.map((action) => (
          <RowActionItem
            key={action.label}
            action={action}
            onChoose={() => (chosen.current = action)}
          />
        ))}
        {regular.length > 0 && destructive.length > 0 ? <DropdownMenuSeparator /> : null}
        {destructive.map((action) => (
          <RowActionItem
            key={action.label}
            action={action}
            onChoose={() => (chosen.current = action)}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RowActionItem({ action, onChoose }: { action: RowAction; onChoose: () => void }) {
  return (
    <DropdownMenuItem
      variant={action.destructive === true ? 'destructive' : 'default'}
      disabled={action.disabled}
      onSelect={onChoose}
    >
      {action.icon}
      {action.label}
    </DropdownMenuItem>
  );
}
