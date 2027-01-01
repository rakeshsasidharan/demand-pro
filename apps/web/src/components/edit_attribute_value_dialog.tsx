import { UpdateAttributeValueSchema, type AttributeDimension } from '@demandpro/domain';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { MutationError } from '../admin/blocking_errors';
import { returnFocusTo } from '../admin/dimension_dialogs';
import { TextField } from '../admin/form_fields';
import type { ValueRow } from '../admin/attribute_values';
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

const EditValueSchema = z.object({ description: UpdateAttributeValueSchema.shape.description });
type EditValueForm = z.infer<typeof EditValueSchema>;

export interface EditAttributeValueDialogProps {
  readonly dimension: Pick<AttributeDimension, 'id'>;
  readonly attribute: { readonly id: string; readonly name: string };
  readonly value: ValueRow;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The `⋯` button that opened the dialog, which gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

/** Edit a value's description (UI spec §10.6) in a `Dialog`; the code never changes (D16). */
export function EditAttributeValueDialog({
  dimension,
  attribute,
  value,
  open,
  onOpenChange,
  returnFocus,
}: EditAttributeValueDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <EditValueFormBody
          dimension={dimension}
          attribute={attribute}
          value={value}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function EditValueFormBody({
  dimension,
  attribute,
  value,
  onClose,
}: {
  dimension: EditAttributeValueDialogProps['dimension'];
  attribute: EditAttributeValueDialogProps['attribute'];
  value: ValueRow;
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const update = useAdminMutation(
    (body: EditValueForm) =>
      endpoints.admin.updateAttributeValue(dimension.id, attribute.id, value.id, body),
    { dimensionId: dimension.id, onSuccess: onClose },
  );
  const form = useForm<EditValueForm, unknown, EditValueForm>({
    resolver: zodResolver(EditValueSchema),
    mode: 'onBlur',
    defaultValues: { description: value.description },
  });
  const pending = update.isPending;
  const submit = form.handleSubmit((body) => update.mutate(body));
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Edit {value.code}</DialogTitle>
        <DialogDescription>
          The {attribute.name} value keeps its code, {value.code}, and its main items.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={update.error} />
      <FieldGroup className="gap-4">
        <TextField control={form.control} name="description" label="Description" />
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? <Spinner aria-hidden="true" /> : null}
          Save description
        </Button>
      </DialogFooter>
    </form>
  );
}
