import { toast } from 'sonner';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { blockingData, MutationError } from './blocking_errors';
import { useAdminMutation } from './use_admin_mutation';

export interface DeleteDialogProps {
  readonly name: string;
  readonly id: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The `⋯` button that opened the dialog; it gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
  /** Runs once the server has deleted the object. */
  readonly onDeleted?: () => void;
}

/**
 * Delete a measure through `ConfirmDialog` (UI spec §10.7). The server refuses while the measure
 * has values or a worksheet shows it (D16); the dialog then lists what blocks it.
 */
export function DeleteMeasureDialog({
  id,
  name,
  open,
  onOpenChange,
  returnFocus,
  onDeleted,
}: DeleteDialogProps) {
  const endpoints = useEndpoints();
  const remove = useAdminMutation(() => endpoints.admin.deleteMeasure(id), {
    onSuccess: () => {
      onOpenChange(false);
      toast.success(`Measure ${name} deleted`);
      onDeleted?.();
    },
  });
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        // The next attempt starts without the last refusal.
        if (!next) {
          remove.reset();
        }
        onOpenChange(next);
      }}
      title={`Delete measure ${name}?`}
      description={`${name} will be removed from the model. A measure that has values, or that a worksheet shows, cannot be deleted. This cannot be undone.`}
      confirmLabel="Delete measure"
      returnFocus={returnFocus}
      pending={remove.isPending}
      blocked={blockingData(remove.error).length > 0}
      alert={<MutationError error={remove.error} />}
      onConfirm={() => remove.mutate(undefined)}
    />
  );
}

/**
 * Delete a worksheet definition through `ConfirmDialog` (UI spec §10.7). Saved views that use it
 * block the delete (D16) and are listed in the dialog.
 */
export function DeleteWorksheetDialog({
  id,
  name,
  open,
  onOpenChange,
  returnFocus,
  onDeleted,
}: DeleteDialogProps) {
  const endpoints = useEndpoints();
  const remove = useAdminMutation(() => endpoints.admin.deleteWorksheet(id), {
    onSuccess: () => {
      onOpenChange(false);
      toast.success(`Worksheet ${name} deleted`);
      onDeleted?.();
    },
  });
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          remove.reset();
        }
        onOpenChange(next);
      }}
      title={`Delete worksheet ${name}?`}
      description={`The worksheet ${name} will be removed for everyone who uses it. Its measures and values are kept. Saved views of it block the delete. This cannot be undone.`}
      confirmLabel="Delete worksheet"
      returnFocus={returnFocus}
      pending={remove.isPending}
      blocked={blockingData(remove.error).length > 0}
      alert={<MutationError error={remove.error} />}
      onConfirm={() => remove.mutate(undefined)}
    />
  );
}

/**
 * Delete a scenario through `ConfirmDialog` (UI spec §10.10). The default and the baseline
 * scenario cannot be deleted; the server refuses them and the dialog shows why.
 */
export function DeleteScenarioDialog({
  id,
  name,
  open,
  onOpenChange,
  returnFocus,
  onDeleted,
}: DeleteDialogProps) {
  const endpoints = useEndpoints();
  const remove = useAdminMutation(() => endpoints.admin.deleteScenario(id), {
    onSuccess: () => {
      onOpenChange(false);
      toast.success(`Scenario ${name} deleted`);
      onDeleted?.();
    },
  });
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          remove.reset();
        }
        onOpenChange(next);
      }}
      title={`Delete scenario ${name}?`}
      description={`The scenario ${name} and its values will no longer be available to anyone. The default and the baseline scenario cannot be deleted. This cannot be undone.`}
      confirmLabel="Delete scenario"
      returnFocus={returnFocus}
      pending={remove.isPending}
      blocked={blockingData(remove.error).length > 0}
      alert={<MutationError error={remove.error} />}
      onConfirm={() => remove.mutate(undefined)}
    />
  );
}
