import { CreateCubeSchema, type CreateCube, type ReadCube } from '@demandpro/domain';
import { ArrowUpIcon } from 'lucide-react';
import { useId } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { RowActions } from '../components/row_actions';
import { blockingData, MutationError } from './blocking_errors';
import { plural, returnFocusTo } from './dimension_dialogs';
import { useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { zodResolver } from '@/lib/zod_resolver';

/** A dimension a cube can be built from. */
export interface DimensionChoice {
  readonly id: string;
  readonly name: string;
}

interface DialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** For a dialog opened from a row's menu: the `⋯` button that gets focus back on close. */
  readonly returnFocus?: HTMLElement | null;
}

const CodeRule = CreateCubeSchema.shape.code;
const NameRule = CreateCubeSchema.shape.name;

/** Code, name and the ordered, non-time dimensions of a new cube. */
export const NewCubeFormSchema = z.object({
  code: CodeRule,
  name: NameRule,
  dimensionIds: CreateCubeSchema.shape.dimensionIds,
});
type NewCubeForm = z.input<typeof NewCubeFormSchema>;

/** Code and name, as the rename dialog edits them. */
export const CubeDetailsFormSchema = z.object({ name: NameRule, code: CodeRule });
type CubeDetailsForm = z.input<typeof CubeDetailsFormSchema>;

/**
 * "New cube" (UI spec §10.5): code, name and the dimensions in a `Dialog`. Time is always
 * included. On success it opens the new cube.
 */
export function NewCubeDialog({
  dimensions,
  open,
  onOpenChange,
  returnFocus,
}: DialogProps & { readonly dimensions: readonly DimensionChoice[] }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <NewCubeFormBody dimensions={dimensions} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function NewCubeFormBody({
  dimensions,
  onClose,
}: {
  dimensions: readonly DimensionChoice[];
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const id = useId();
  const create = useAdminMutation((body: CreateCube) => endpoints.admin.createCube(body));
  const form = useForm<NewCubeForm, unknown, CreateCube>({
    resolver: zodResolver(NewCubeFormSchema),
    mode: 'onBlur',
    defaultValues: { code: '', name: '', dimensionIds: [] },
  });
  const pending = create.isPending;
  const nameOf = (dimensionId: string): string =>
    dimensions.find((dimension) => dimension.id === dimensionId)?.name ?? dimensionId;

  const submit = form.handleSubmit((body) =>
    create.mutate(body, {
      onSuccess: (result) => {
        const created = (result as { data?: { id?: unknown } }).data?.id;
        onClose();
        if (typeof created === 'string' || typeof created === 'number') {
          void navigate(`/admin/cubes/${encodeURIComponent(String(created))}`);
        }
      },
    }),
  );

  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>New cube</DialogTitle>
        <DialogDescription>
          Name the cube and choose the dimensions it combines. Time is always included.
        </DialogDescription>
      </DialogHeader>
      <MutationError error={create.error} />
      <FieldGroup className="gap-4">
        <Controller
          name="code"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-code`}>Cube code</FieldLabel>
              <Input
                {...field}
                id={`${id}-code`}
                autoComplete="off"
                aria-invalid={fieldState.invalid}
              />
              <FieldDescription>A stable, unique code, such as SALES.</FieldDescription>
              <FieldError errors={[fieldState.error]} />
            </Field>
          )}
        />
        <Controller
          name="name"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-name`}>Cube name</FieldLabel>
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
          name="dimensionIds"
          control={form.control}
          render={({ field, fieldState }) => {
            const chosen = field.value;
            const move = (index: number, by: -1 | 1): void => {
              const next = [...chosen];
              const other = index + by;
              const moved = next[index];
              const swapped = next[other];
              if (moved === undefined || swapped === undefined) {
                return;
              }
              next[index] = swapped;
              next[other] = moved;
              field.onChange(next);
            };
            return (
              <FieldSet className="gap-2" data-invalid={fieldState.invalid}>
                <FieldLegend variant="label" className="mb-0">
                  Dimensions
                </FieldLegend>
                <FieldDescription>
                  Time is always included. Choose at least one other dimension.
                </FieldDescription>
                {dimensions.length === 0 ? (
                  <FieldDescription>Create a dimension first.</FieldDescription>
                ) : null}
                <FieldGroup className="gap-2">
                  {dimensions.map((dimension) => (
                    <Field key={dimension.id} orientation="horizontal">
                      <Checkbox
                        id={`${id}-dimension-${dimension.id}`}
                        checked={chosen.includes(dimension.id)}
                        onCheckedChange={(checked) =>
                          field.onChange(
                            checked === true
                              ? [...chosen, dimension.id]
                              : chosen.filter((chosenId) => chosenId !== dimension.id),
                          )
                        }
                        onBlur={field.onBlur}
                      />
                      <FieldLabel
                        htmlFor={`${id}-dimension-${dimension.id}`}
                        className="font-normal"
                      >
                        {dimension.name}
                      </FieldLabel>
                    </Field>
                  ))}
                </FieldGroup>
                {chosen.length > 1 ? (
                  <ItemGroup aria-label="Dimension order" className="gap-2">
                    {chosen.map((dimensionId, index) => (
                      <Item key={dimensionId} role="listitem" variant="outline" size="sm">
                        <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                          {index + 1}
                        </ItemMedia>
                        <ItemContent className="min-w-0">
                          <ItemTitle className="w-full min-w-0">
                            <span className="truncate">{nameOf(dimensionId)}</span>
                          </ItemTitle>
                        </ItemContent>
                        <ItemActions>
                          <RowActions
                            name={nameOf(dimensionId)}
                            actions={[
                              {
                                label: 'Move up',
                                icon: <ArrowUpIcon aria-hidden="true" />,
                                disabled: index === 0,
                                onSelect: () => move(index, -1),
                              },
                              {
                                label: 'Move down',
                                disabled: index === chosen.length - 1,
                                onSelect: () => move(index, 1),
                              },
                            ]}
                          />
                        </ItemActions>
                      </Item>
                    ))}
                  </ItemGroup>
                ) : null}
                <FieldError errors={[fieldState.error]} />
              </FieldSet>
            );
          }}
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
          Create cube
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Rename a cube (UI spec §10.6): its name and code in a `Dialog`. */
export function RenameCubeDialog({
  cube,
  open,
  onOpenChange,
  returnFocus,
}: DialogProps & { readonly cube: ReadCube }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <RenameCubeFormBody cube={cube} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RenameCubeFormBody({ cube, onClose }: { cube: ReadCube; onClose: () => void }) {
  const endpoints = useEndpoints();
  const id = useId();
  const update = useAdminMutation(
    (body: { name: string; code: string }) => endpoints.admin.updateCube(cube.id, body),
    { onSuccess: onClose },
  );
  const form = useForm<CubeDetailsForm, unknown, { name: string; code: string }>({
    resolver: zodResolver(CubeDetailsFormSchema),
    mode: 'onBlur',
    defaultValues: { name: cube.name, code: cube.code },
  });
  const pending = update.isPending;
  const submit = form.handleSubmit((body) =>
    update.mutate({ name: body.name.trim(), code: body.code.trim() }),
  );

  return (
    <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
      <DialogHeader>
        <DialogTitle>Rename {cube.name}</DialogTitle>
        <DialogDescription>Measures and worksheets keep using it.</DialogDescription>
      </DialogHeader>
      <MutationError error={update.error} />
      <FieldGroup className="gap-4">
        <Controller
          name="name"
          control={form.control}
          render={({ field, fieldState }) => (
            <Field data-invalid={fieldState.invalid}>
              <FieldLabel htmlFor={`${id}-name`}>Cube name</FieldLabel>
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
              <FieldLabel htmlFor={`${id}-code`}>Cube code</FieldLabel>
              <Input
                {...field}
                id={`${id}-code`}
                autoComplete="off"
                aria-invalid={fieldState.invalid}
              />
              <FieldDescription>Import files refer to the cube by its code.</FieldDescription>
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
          Rename cube
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Delete a cube through `ConfirmDialog` (UI spec §10.7). The server refuses while measures or
 * values use it (D16); the dialog then lists what blocks it and keeps confirm disabled.
 */
export function DeleteCubeDialog({
  cube,
  intersectionCount,
  open,
  onOpenChange,
  returnFocus,
  onDeleted,
}: DialogProps & {
  readonly cube: ReadCube;
  /** The cube's intersections, when they are loaded. */
  readonly intersectionCount?: number;
  readonly onDeleted?: () => void;
}) {
  const endpoints = useEndpoints();
  const remove = useAdminMutation(() => endpoints.admin.deleteCube(cube.id), {
    onSuccess: () => {
      onOpenChange(false);
      toast.success(`Cube ${cube.name} deleted`);
      onDeleted?.();
    },
  });
  const intersections =
    intersectionCount === undefined
      ? 'its intersections'
      : plural(intersectionCount, 'intersection');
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
      title={`Delete cube ${cube.name}?`}
      description={`${cube.name} and ${intersections} will be deleted. Measures and values that use it block the delete. This cannot be undone.`}
      confirmLabel="Delete cube"
      returnFocus={returnFocus}
      pending={remove.isPending}
      blocked={blockingData(remove.error).length > 0}
      alert={<MutationError error={remove.error} />}
      onConfirm={() => remove.mutate(undefined)}
    />
  );
}
