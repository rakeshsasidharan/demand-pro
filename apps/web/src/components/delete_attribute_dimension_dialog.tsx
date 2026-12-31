import type { AttributeDimension } from '@demandpro/domain';
import { toast } from 'sonner';
import { useEndpoints } from '../api/api_context';
import { blockingData, MutationError } from '../admin/blocking_errors';
import { plural } from '../admin/dimension_dialogs';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { ConfirmDialog } from './confirm_dialog';

export interface DeleteAttributeDimensionDialogProps {
  readonly dimension: Pick<AttributeDimension, 'id' | 'name' | 'mainItem' | 'attributes'>;
  /** The number of main items, once they are loaded. */
  readonly itemCount?: number | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocus?: HTMLElement | null;
  readonly onDeleted?: () => void;
}

/**
 * Delete a dimension through `ConfirmDialog` (UI spec §10.7). The server refuses while cubes or
 * values use it (D16); the dialog then lists what blocks it and keeps confirm disabled.
 */
export function DeleteAttributeDimensionDialog({
  dimension,
  itemCount,
  open,
  onOpenChange,
  returnFocus,
  onDeleted,
}: DeleteAttributeDimensionDialogProps) {
  const endpoints = useEndpoints();
  const remove = useAdminMutation(() => endpoints.admin.deleteDimension(dimension.id), {
    onSuccess: () => {
      onOpenChange(false);
      toast.success(`Dimension ${dimension.name} deleted`);
      onDeleted?.();
    },
  });
  const items =
    itemCount === undefined
      ? `its ${dimension.mainItem.name.toLowerCase()} entries`
      : plural(itemCount, 'main item');
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          remove.reset();
        }
        onOpenChange(next);
      }}
      title={`Delete dimension ${dimension.name}?`}
      description={`${dimension.name}, its ${plural(dimension.attributes.length, 'attribute')} and ${items} will be deleted. Cubes and values that use it block the delete. This cannot be undone.`}
      confirmLabel="Delete dimension"
      returnFocus={returnFocus}
      pending={remove.isPending}
      blocked={blockingData(remove.error).length > 0}
      alert={<MutationError error={remove.error} />}
      onConfirm={() => remove.mutate(undefined)}
    />
  );
}
