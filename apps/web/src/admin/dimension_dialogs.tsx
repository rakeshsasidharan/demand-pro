import {
  CreateDimensionSchema,
  MAX_DIMENSION_LEVELS,
  type CreateDimension,
  type Dimension,
  type UpdateDimension,
} from '@demandpro/domain';
import { PlusIcon, XIcon } from 'lucide-react';
import { useId } from 'react';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { blockingData, MutationError } from './blocking_errors';
import { useAdminMutation } from './use_admin_mutation';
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
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from '@/components/ui/input_group';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { zodResolver } from '@/lib/zod_resolver';

/** "1 level", "1,240 members". */
export function plural(count: number, noun: string): string {
  return `${count.toLocaleString()} ${noun}${count === 1 ? '' : 's'}`;
}

const CodeRule = CreateDimensionSchema.shape.code;
const NameRule = CreateDimensionSchema.shape.name;

/** The new-dimension form: level rows are objects so react-hook-form can key them. */
export const NewDimensionFormSchema = z
  .object({
    code: CodeRule,
    name: NameRule,
    levels: z
      .array(z.object({ name: CreateDimensionSchema.shape.levels.element }))
      .min(1, 'add at least one level')
      .max(MAX_DIMENSION_LEVELS, `at most ${MAX_DIMENSION_LEVELS} levels`),
  })
  .superRefine((form, ctx) => {
    const seen = new Set<string>();
    form.levels.forEach((level, index) => {
      const key = level.name.trim().toLowerCase();
      if (key !== '' && seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['levels', index, 'name'],
          message: `"${level.name.trim()}" is listed more than once`,
        });
      }
      seen.add(key);
    });
  })
  .transform((form): CreateDimension => ({
    code: form.code,
    name: form.name,
    levels: form.levels.map((level) => level.name),
  }));
type NewDimensionForm = z.input<typeof NewDimensionFormSchema>;

/** Code and name, as the rename dialog edits them. */
export const DimensionDetailsFormSchema = z.object({ name: NameRule, code: CodeRule });
type DimensionDetailsForm = z.input<typeof DimensionDetailsFormSchema>;

interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** For a dialog opened from a row's menu: the `⋯` button that gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

/** Gives focus back to `target` on close, when the element that opened the dialog is gone. */
export function returnFocusTo(target: HTMLElement | null | undefined) {
  return (event: Event): void => {
    if (target?.isConnected === true) {
      event.preventDefault();
      target.focus();
    }
  };
}

/**
 * "New dimension" (UI spec §10.5): code, name and the first levels in a `Dialog`. On success it
 * opens the new dimension.
 */
export function NewDimensionDialog({ open, onOpenChange }: DialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <NewDimensionFormBody onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function NewDimensionFormBody({ onClose }: { onClose: () => void }) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const id = useId();
  const create = useAdminMutation((body: CreateDimension) => endpoints.admin.createDimension(body));
  const form = useForm<NewDimensionForm, unknown, CreateDimension>({
    resolver: zodResolver(NewDimensionFormSchema),
    mode: 'onBlur',
    defaultValues: { code: '', name: '', levels: [{ name: '' }] },
  });
  const levels = useFieldArray({ control: form.control, name: 'levels' });
  const levelsError = (form.formState.errors.levels as { message?: string } | undefined)?.message;
  const pending = create.isPending;

  const submit = form.handleSubmit((body) =>
    create.mutate(body, {
      onSuccess: (result) => {
        const created = (result as { data?: { id?: unknown } }).data?.id;
        onClose();
        if (typeof created === 'string' || typeof created === 'number') {
          void navigate(`/admin/dimensions/${encodeURIComponent(String(created))}`);
        }
      },
    }),
  );

  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New dimension</DialogTitle>
        <DialogDescription>
          Name the dimension and its levels, top to leaf. The root member All is added for you.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={create.error} />
      <FieldGroup className="gap-4">
        <Controller
          name="code"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-code`}>Code</FieldLabel>
              <Input
                {...field}
                id={`${id}-code`}
                autoComplete="off"
                aria-invalid={fieldState.invalid}
              />
              <FieldDescription>A stable, unique code, such as PRODUCT.</FieldDescription>
              <FieldError errors={[fieldState.error]} />
            </Field>
          )}
        />
        <Controller
          name="name"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                {...field}
                id={`${id}-name`}
                autoComplete="off"
                aria-invalid={fieldState.invalid}
              />
              <FieldError errors={[fieldState.error]} />
            </Field>
          )}
        />
        <FieldSet className="gap-2">
          <FieldLegend variant="label" className="mb-0">
            Levels
          </FieldLegend>
          <FieldDescription>
            Top to leaf, at most {MAX_DIMENSION_LEVELS}. Levels can be added later.
          </FieldDescription>
          <FieldGroup className="gap-2">
            {levels.fields.map((item, index) => (
              <Controller
                key={item.id}
                name={`levels.${index}.name`}
                control={form.control}
                render={({ field, fieldState }) => (
                  <Field data-invalid={fieldState.invalid}>
                    <FieldLabel htmlFor={`${id}-level-${index}`} className="sr-only">
                      Level {index + 1}
                    </FieldLabel>
                    <InputGroup>
                      <InputGroupAddon>
                        <InputGroupText className="tabular-nums">{index + 1}</InputGroupText>
                      </InputGroupAddon>
                      <InputGroupInput
                        {...field}
                        id={`${id}-level-${index}`}
                        autoComplete="off"
                        aria-invalid={fieldState.invalid}
                      />
                      <InputGroupAddon align="inline-end">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <InputGroupButton
                              size="icon-xs"
                              aria-label={`Remove level ${index + 1}`}
                              disabled={levels.fields.length === 1 || pending}
                              onClick={() => levels.remove(index)}
                            >
                              <XIcon aria-hidden="true" />
                            </InputGroupButton>
                          </TooltipTrigger>
                          <TooltipContent>Remove level {index + 1}</TooltipContent>
                        </Tooltip>
                      </InputGroupAddon>
                    </InputGroup>
                    <FieldError errors={[fieldState.error]} />
                  </Field>
                )}
              />
            ))}
          </FieldGroup>
          {levelsError === undefined ? null : <FieldError>{levelsError}</FieldError>}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            disabled={levels.fields.length >= MAX_DIMENSION_LEVELS || pending}
            onClick={() => levels.append({ name: '' })}
          >
            <PlusIcon aria-hidden="true" />
            Add level
          </Button>
        </FieldSet>
      </FieldGroup>
      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="outline" disabled={pending}>
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={pending}>
          {pending ? <Spinner aria-hidden="true" /> : null}
          Create dimension
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Rename a dimension (UI spec §10.6): its name and code in a `Dialog`. */
export function RenameDimensionDialog({
  dimension,
  open,
  onOpenChange,
  returnFocus,
}: DialogProps & { readonly dimension: Dimension }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <RenameDimensionFormBody dimension={dimension} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameDimensionFormBody({
  dimension,
  onClose,
}: {
  dimension: Dimension;
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const id = useId();
  const update = useAdminMutation(
    (body: UpdateDimension) => endpoints.admin.updateDimension(dimension.id, body),
    { dimensionId: dimension.id, onSuccess: onClose },
  );
  const form = useForm<DimensionDetailsForm, unknown, UpdateDimension>({
    resolver: zodResolver(DimensionDetailsFormSchema),
    mode: 'onBlur',
    defaultValues: { name: dimension.name, code: dimension.code },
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
        <Controller
          name="name"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-name`}>Dimension name</FieldLabel>
              <Input
                {...field}
                id={`${id}-name`}
                autoComplete="off"
                aria-invalid={fieldState.invalid}
              />
              <FieldError errors={[fieldState.error]} />
            </Field>
          )}
        />
        <Controller
          name="code"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-code`}>Dimension code</FieldLabel>
              <Input
                {...field}
                id={`${id}-code`}
                autoComplete="off"
                aria-invalid={fieldState.invalid}
              />
              <FieldDescription>Import files refer to the dimension by its code.</FieldDescription>
              <FieldError errors={[fieldState.error]} />
            </Field>
          )}
        />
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

/**
 * Delete a dimension through `ConfirmDialog` (UI spec §10.7). The server refuses while cubes or
 * values use it (D16); the dialog then lists what blocks it and keeps confirm disabled.
 */
export function DeleteDimensionDialog({
  dimension,
  memberCount,
  open,
  onOpenChange,
  returnFocus,
  onDeleted,
}: DialogProps & {
  readonly dimension: Dimension;
  /** Members below the root, when they are loaded. */
  readonly memberCount?: number;
  readonly onDeleted?: () => void;
}) {
  const endpoints = useEndpoints();
  const remove = useAdminMutation(() => endpoints.admin.deleteDimension(dimension.id), {
    onSuccess: () => {
      onOpenChange(false);
      toast.success(`Dimension ${dimension.name} deleted`);
      onDeleted?.();
    },
  });
  const members = memberCount === undefined ? 'its members' : plural(memberCount, 'member');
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
      title={`Delete dimension ${dimension.name}?`}
      description={`${dimension.name}, its ${plural(dimension.levels.length, 'level')} and ${members} will be deleted. Cubes and values that use it block the delete. This cannot be undone.`}
      confirmLabel="Delete dimension"
      returnFocus={returnFocus}
      pending={remove.isPending}
      blocked={blockingData(remove.error).length > 0}
      alert={<MutationError error={remove.error} />}
      onConfirm={() => remove.mutate(undefined)}
    />
  );
}
