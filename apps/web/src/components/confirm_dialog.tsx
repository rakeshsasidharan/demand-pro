import type * as React from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert_dialog';
import { Spinner } from '@/components/ui/spinner';

export interface ConfirmDialogProps {
  /** Controlled open state; leave out with `trigger` to let the dialog manage it. */
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** The element that opens the dialog; focus returns to it when the dialog closes. */
  readonly trigger?: React.ReactElement;
  /** Names the action and the object: "Delete level Category?". */
  readonly title: string;
  /** The consequence, with numbers: "1,240 members … will be deleted. This cannot be undone." */
  readonly description: React.ReactNode;
  /** Repeats the verb: "Delete level". */
  readonly confirmLabel: string;
  /** Destructive actions use the destructive button; other wide-reaching actions do not. */
  readonly destructive?: boolean;
  /** While the action runs, confirm shows a spinner and nothing can be pressed or dismissed. */
  readonly pending?: boolean;
  /**
   * An `Alert` shown above the buttons, such as the data the server says blocks the action
   * (D16, UI spec §10.7).
   */
  readonly alert?: React.ReactNode;
  /** Disables confirm, for example while blocking data remains; say why in `alert`. */
  readonly blocked?: boolean;
  /** Choices that shape the action, such as "Also delete its descendants", under the description. */
  readonly children?: React.ReactNode;
  /**
   * Where focus goes when the dialog closes, for a dialog opened from a menu: by then the menu
   * item that opened it is gone. Without it, focus returns to the trigger or what had focus.
   */
  readonly returnFocus?: HTMLElement | null;
  /** Runs the action. The dialog stays open; close it when the action succeeds. */
  readonly onConfirm: () => void;
}

/**
 * The confirmation for every destructive, irreversible or wide-reaching action (UI spec §10.7),
 * built on `AlertDialog`: it traps focus, Esc cancels, and focus returns to what opened it.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  trigger,
  title,
  description,
  confirmLabel,
  destructive = true,
  pending = false,
  alert,
  blocked = false,
  children,
  returnFocus,
  onConfirm,
}: ConfirmDialogProps) {
  const controlled = open === undefined ? {} : { open };
  return (
    <AlertDialog
      {...controlled}
      onOpenChange={(next) => {
        // A running action cannot be dismissed half-way.
        if (!(pending && !next)) {
          onOpenChange?.(next);
        }
      }}
    >
      {trigger === undefined ? null : <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger>}
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          if (returnFocus?.isConnected === true) {
            event.preventDefault();
            returnFocus.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        {alert}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={destructive ? 'destructive' : 'default'}
            disabled={pending || blocked}
            onClick={(event) => {
              // The dialog closes when the caller says the action succeeded, not on click.
              event.preventDefault();
              onConfirm();
            }}
          >
            {pending ? <Spinner aria-hidden="true" /> : null}
            {confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
