import { PlusIcon, TagsIcon, Trash2Icon } from 'lucide-react';
import { useId } from 'react';
import { Controller, useFieldArray, useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { FormFooter } from '../components/form_footer';
import { MutationError } from './blocking_errors';
import type { TreeMember } from './member_tree';
import { useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldError, FieldGroup, FieldLabel, FieldSeparator } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native_select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { zodResolver } from '@/lib/zod_resolver';

type Attributes = TreeMember['attributes'];

const AttributeRowSchema = z.object({
  name: z.string(),
  type: z.enum(['text', 'number', 'yes_no']),
  value: z.string(),
});
type AttributeRow = z.infer<typeof AttributeRowSchema>;

/**
 * The attribute rows, checked as a whole (names present and unique, numbers numeric) and turned
 * into the API's attribute object; no attributes at all clear them (`null`).
 */
export const AttributesFormSchema = z
  .object({ attributes: z.array(AttributeRowSchema) })
  .superRefine((form, ctx) => {
    const seen = new Set<string>();
    form.attributes.forEach((row, index) => {
      const name = row.name.trim();
      if (name === '') {
        ctx.addIssue({
          code: 'custom',
          path: ['attributes', index, 'name'],
          message: 'every attribute needs a name',
        });
      } else if (seen.has(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['attributes', index, 'name'],
          message: `the attribute “${name}” is listed more than once`,
        });
      }
      seen.add(name);
      if (
        row.type === 'number' &&
        (row.value.trim() === '' || !Number.isFinite(Number(row.value)))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['attributes', index, 'value'],
          message: `“${name === '' ? 'this attribute' : name}” must be a number`,
        });
      }
    });
  })
  .transform((form): Attributes | null => {
    const value: Attributes = {};
    for (const row of form.attributes) {
      const name = row.name.trim();
      value[name] =
        row.type === 'number'
          ? Number(row.value)
          : row.type === 'yes_no'
            ? row.value === 'yes'
            : row.value;
    }
    return Object.keys(value).length === 0 ? null : value;
  });
type AttributesForm = z.input<typeof AttributesFormSchema>;

function toRows(attributes: Attributes): AttributeRow[] {
  return Object.entries(attributes).map(([name, value]) => ({
    name,
    type: typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'yes_no' : 'text',
    value: typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value ?? ''),
  }));
}

/**
 * The attributes card of the selected member (UI spec §10.10): one compact row of `Field`s per
 * attribute (name, type, value), an add-attribute row and a `FormFooter`.
 */
export function AttributeGrid({
  dimensionId,
  member,
}: {
  dimensionId: string;
  member: TreeMember;
}) {
  const endpoints = useEndpoints();
  const id = useId();
  const form = useForm<AttributesForm, unknown, Attributes | null>({
    resolver: zodResolver(AttributesFormSchema),
    mode: 'onBlur',
    defaultValues: { attributes: toRows(member.attributes) },
  });
  const rows = useFieldArray({ control: form.control, name: 'attributes' });
  const live = useWatch({ control: form.control, name: 'attributes' });
  const save = useAdminMutation(
    (attributes: Attributes | null) =>
      endpoints.admin.updateMember(dimensionId, member.id, { attributes }),
    { dimensionId },
  );
  const submit = form.handleSubmit((attributes) =>
    save.mutate(attributes, { onSuccess: () => form.reset(form.getValues()) }),
  );
  const nameOf = (index: number): string => live[index]?.name.trim() || 'attribute';

  return (
    <Card role="region" aria-labelledby={`${id}-title`}>
      <CardHeader>
        <CardTitle id={`${id}-title`} role="heading" aria-level={2} className="truncate">
          Attributes of {member.name}
        </CardTitle>
        <CardDescription>Facts about the member, such as a colour or a size.</CardDescription>
      </CardHeader>
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-6">
        <CardContent className="flex flex-col gap-4">
          <MutationError error={save.error} />
          {rows.fields.length === 0 ? (
            <Empty className="p-4">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <TagsIcon aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No attributes yet</EmptyTitle>
                <EmptyDescription>Add one to describe {member.name}.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <FieldGroup className="gap-4">
              {rows.fields.map((item, index) => (
                <div key={item.id} className="flex flex-col gap-2">
                  {index > 0 ? <FieldSeparator /> : null}
                  <div className="flex items-start gap-2">
                    <Controller
                      name={`attributes.${index}.name`}
                      control={form.control}
                      render={({ field, fieldState }) => (
                        <Field data-invalid={fieldState.invalid} className="min-w-0 flex-1">
                          <FieldLabel htmlFor={`${id}-name-${index}`} className="sr-only">
                            Attribute name
                          </FieldLabel>
                          <Input
                            {...field}
                            id={`${id}-name-${index}`}
                            placeholder="Name"
                            autoComplete="off"
                            aria-invalid={fieldState.invalid}
                          />
                          <FieldError errors={[fieldState.error]} />
                        </Field>
                      )}
                    />
                    <Controller
                      name={`attributes.${index}.type`}
                      control={form.control}
                      render={({ field }) => (
                        <Field className="w-auto shrink-0">
                          <FieldLabel htmlFor={`${id}-type-${index}`} className="sr-only">
                            Type of {nameOf(index)}
                          </FieldLabel>
                          <NativeSelect
                            {...field}
                            id={`${id}-type-${index}`}
                            className="w-28"
                            onChange={(event) => {
                              field.onChange(event);
                              form.setValue(
                                `attributes.${index}.value`,
                                event.target.value === 'yes_no' ? 'no' : '',
                              );
                            }}
                          >
                            <NativeSelectOption value="text">Text</NativeSelectOption>
                            <NativeSelectOption value="number">Number</NativeSelectOption>
                            <NativeSelectOption value="yes_no">Yes / no</NativeSelectOption>
                          </NativeSelect>
                        </Field>
                      )}
                    />
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove ${nameOf(index)}`}
                          onClick={() => rows.remove(index)}
                        >
                          <Trash2Icon aria-hidden="true" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Remove {nameOf(index)}</TooltipContent>
                    </Tooltip>
                  </div>
                  <Controller
                    name={`attributes.${index}.value`}
                    control={form.control}
                    render={({ field, fieldState }) => (
                      <Field data-invalid={fieldState.invalid}>
                        <FieldLabel htmlFor={`${id}-value-${index}`} className="sr-only">
                          Value of {nameOf(index)}
                        </FieldLabel>
                        {live[index]?.type === 'yes_no' ? (
                          <NativeSelect
                            {...field}
                            id={`${id}-value-${index}`}
                            value={field.value === 'yes' ? 'yes' : 'no'}
                          >
                            <NativeSelectOption value="yes">Yes</NativeSelectOption>
                            <NativeSelectOption value="no">No</NativeSelectOption>
                          </NativeSelect>
                        ) : (
                          <Input
                            {...field}
                            id={`${id}-value-${index}`}
                            placeholder="Value"
                            autoComplete="off"
                            inputMode={live[index]?.type === 'number' ? 'decimal' : undefined}
                            className={
                              live[index]?.type === 'number' ? 'text-right tabular-nums' : undefined
                            }
                            aria-invalid={fieldState.invalid}
                          />
                        )}
                        <FieldError errors={[fieldState.error]} />
                      </Field>
                    )}
                  />
                </div>
              ))}
            </FieldGroup>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={() => rows.append({ name: '', type: 'text', value: '' })}
          >
            <PlusIcon aria-hidden="true" />
            Add attribute
          </Button>
        </CardContent>
        <FormFooter
          submitLabel="Save attributes"
          pending={save.isPending}
          onCancel={() => {
            save.reset();
            form.reset();
          }}
        />
      </form>
    </Card>
  );
}
