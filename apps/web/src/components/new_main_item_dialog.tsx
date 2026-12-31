import {
  CreateMainItemSchema,
  type AttributeDimension,
  type CreateMainItem,
} from '@demandpro/domain';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { MutationError } from '../admin/blocking_errors';
import { TextField } from '../admin/form_fields';
import { attributesByName, type AttributeColumn } from '../admin/main_items';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { ValuePicker } from './value_picker';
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
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Spinner } from '@/components/ui/spinner';
import { zodResolver } from '@/lib/zod_resolver';

const NewItemSchema = z.object({
  code: CreateMainItemSchema.shape.code,
  name: CreateMainItemSchema.shape.name,
});
type NewItemForm = z.infer<typeof NewItemSchema>;

export interface NewMainItemDialogProps {
  readonly dimension: Pick<AttributeDimension, 'id' | 'mainItem'>;
  /** The dimension's attributes with their value lists. */
  readonly attributes: readonly AttributeColumn[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly returnFocus?: HTMLElement | null;
}

/**
 * "Add <main item name>" (UI spec §10.10): code, name and a value picker per attribute, each
 * starting at the blank value `-`, in a `Dialog`. Values are picked from their lists (D29).
 */
export function NewMainItemDialog({
  dimension,
  attributes,
  open,
  onOpenChange,
  returnFocus,
}: NewMainItemDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        onCloseAutoFocus={(event) => {
          if (returnFocus?.isConnected === true) {
            event.preventDefault();
            returnFocus.focus();
          }
        }}
      >
        <NewItemForm
          dimension={dimension}
          attributes={attributes}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function NewItemForm({
  dimension,
  attributes,
  onClose,
}: {
  dimension: NewMainItemDialogProps['dimension'];
  attributes: readonly AttributeColumn[];
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const [values, setValues] = useState<Record<string, string>>({});
  const create = useAdminMutation(
    (body: CreateMainItem) => endpoints.admin.createMainItem(dimension.id, body),
    { dimensionId: dimension.id, onSuccess: onClose },
  );
  const form = useForm<NewItemForm, unknown, NewItemForm>({
    resolver: zodResolver(NewItemSchema),
    mode: 'onBlur',
    defaultValues: { code: '', name: '' },
  });
  const pending = create.isPending;
  const submit = form.handleSubmit((body) =>
    create.mutate({ ...body, ...(Object.keys(values).length > 0 ? { values } : {}) }),
  );
  const noun = dimension.mainItem.name;
  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Add {noun}</DialogTitle>
        <DialogDescription>
          Its code never changes. Pick a value for each attribute; the rest stay blank (-).
        </DialogDescription>
      </DialogHeader>
      <MutationError error={create.error} />
      <FieldGroup className="gap-4">
        <TextField control={form.control} name="code" label="Code" />
        <TextField control={form.control} name="name" label="Name" />
        {attributes.length === 0 ? null : (
          <FieldGroup aria-label="Attribute values" className="max-h-80 gap-2 overflow-y-auto px-1">
            {attributesByName(attributes).map((attribute) => (
              <Field key={attribute.id} orientation="horizontal">
                <FieldLabel className="w-40 shrink-0 font-normal">{attribute.name}</FieldLabel>
                <ValuePicker
                  attribute={attribute}
                  valueId={values[attribute.id]}
                  label={attribute.name}
                  variant="outline"
                  disabled={pending}
                  onPick={(valueId) => {
                    const { [attribute.id]: _previous, ...rest } = values;
                    void _previous;
                    setValues(
                      valueId === attribute.blankId ? rest : { ...rest, [attribute.id]: valueId },
                    );
                  }}
                />
              </Field>
            ))}
          </FieldGroup>
        )}
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? <Spinner aria-hidden="true" /> : null}
          Add {noun}
        </Button>
      </DialogFooter>
    </form>
  );
}
