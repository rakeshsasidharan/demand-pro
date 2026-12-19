import { MoreHorizontalIcon } from 'lucide-react';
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
  readonly onSelect: () => void;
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
 */
export function RowActions({ name, actions }: RowActionsProps) {
  const label = `Actions for ${name}`;
  const regular = actions.filter((action) => action.destructive !== true);
  const destructive = actions.filter((action) => action.destructive === true);
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={label}>
              <MoreHorizontalIcon aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end">
        {regular.map((action) => (
          <RowActionItem key={action.label} action={action} />
        ))}
        {regular.length > 0 && destructive.length > 0 ? <DropdownMenuSeparator /> : null}
        {destructive.map((action) => (
          <RowActionItem key={action.label} action={action} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RowActionItem({ action }: { action: RowAction }) {
  return (
    <DropdownMenuItem
      variant={action.destructive === true ? 'destructive' : 'default'}
      disabled={action.disabled}
      onSelect={action.onSelect}
    >
      {action.icon}
      {action.label}
    </DropdownMenuItem>
  );
}
