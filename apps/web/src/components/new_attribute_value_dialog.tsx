import {
  CreateAttributeValueSchema,
  type AttributeDimension,
  type CreateAttributeValue,
} from '@demandpro/domain';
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

/** The description may stay empty: the value is then described by its code. */
const NewValueSchema = z.object({
  code: CreateAttributeValueSchema.shape.code,
  description: z.string().trim().max(200, 'at most 200 characters'),
});
type NewValueForm = z.infer<typeof NewValueSchema>;

export interface NewAttributeValueDialogProps {
  readonly dimension: Pick<AttributeDimension, 'id'>;
  readonly attribute: { readonly id: string; readonly name: string };
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The element that opened the dialog, which gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

/**
 * "Add value" (UI spec §10.10): the code, which never changes (D16), and the description, in a
 * `Dialog`. The new value is in the attribute's pickers as soon as it is saved.
 */
export function NewAttributeValueDialog({
  dimension,
  attribute,
  open,
  onOpenChange,
  returnFocus,
}: NewAttributeValueDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <NewValueForm
          dimension={dimension}
          attribute={attribute}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function NewValueForm({
  dimension,
  attribute,
  onClose,
}: {
  dimension: NewAttributeValueDialogProps['dimension'];
  attribute: NewAttributeValueDialogProps['attribute'];
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const create = useAdminMutation(
    (body: CreateAttributeValue) =>
      endpoints.admin.createAttributeValue(dimension.id, attribute.id, body),
    { dimensionId: dimension.id, onSuccess: onClose },
  );
  const form = useForm<NewValueForm, unknown, NewValueForm>({
    resolver: zodResolver(NewValueSchema),
    mode: 'onBlur',
    defaultValues: { code: '', description: '' },
  });
  const pending = create.isPending;
  const submit = form.handleSubmit(({ code, description }) =>
    create.mutate({ code, ...(description === '' ? {} : { description }) }),
  );
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Add {attribute.name} value</DialogTitle>
        <DialogDescription>
          The code never changes once it is added. Without a description, the value is described by
          its code.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={create.error} />
      <FieldGroup className="gap-4">
        <TextField control={form.control} name="code" label="Code" />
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
          Add value
        </Button>
      </DialogFooter>
    </form>
  );
}
