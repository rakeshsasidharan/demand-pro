import { CreateAttributeDimensionSchema, type AttributeDimension } from '@demandpro/domain';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { MutationError } from '../admin/blocking_errors';
import { returnFocusTo } from '../admin/dimension_dialogs';
import { TextField } from '../admin/form_fields';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FieldGroup } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { zodResolver } from '@/lib/zod_resolver';

/** The dimension's name and its main item's name; codes never change (D16). */
export const RenameAttributeDimensionSchema = z.object({
  name: CreateAttributeDimensionSchema.shape.name,
  mainItemName: CreateAttributeDimensionSchema.shape.mainItemName,
});
type RenameForm = z.infer<typeof RenameAttributeDimensionSchema>;

export interface RenameAttributeDimensionDialogProps {
  readonly dimension: Pick<AttributeDimension, 'id' | 'name' | 'mainItem'>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The `⋯` button that opened the dialog, which gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

/** Rename a dimension and its main item (UI spec §10.6) in a `Dialog`. */
export function RenameAttributeDimensionDialog({
  dimension,
  open,
  onOpenChange,
  returnFocus,
}: RenameAttributeDimensionDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <RenameForm dimension={dimension} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameForm({
  dimension,
  onClose,
}: {
  dimension: RenameAttributeDimensionDialogProps['dimension'];
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const update = useAdminMutation(
    (body: RenameForm) => endpoints.admin.updateAttributeDimension(dimension.id, body),
    { dimensionId: dimension.id, onSuccess: onClose },
  );
  const form = useForm<RenameForm, unknown, RenameForm>({
    resolver: zodResolver(RenameAttributeDimensionSchema),
    mode: 'onBlur',
    defaultValues: { name: dimension.name, mainItemName: dimension.mainItem.name },
  });
  const pending = update.isPending;
  const submit = form.handleSubmit((body) => update.mutate(body));
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Rename {dimension.name}</DialogTitle>
        <DialogDescription>Cubes, measures and worksheets keep using it.</DialogDescription>
      </DialogHeader>
      <MutationError error={update.error} />
      <FieldGroup className="gap-4">
        <TextField control={form.control} name="name" label="Dimension name" />
        <TextField control={form.control} name="mainItemName" label="Main item name" />
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? <Spinner aria-hidden="true" /> : null}
          Rename dimension
        </Button>
      </DialogFooter>
    </form>
  );
}
