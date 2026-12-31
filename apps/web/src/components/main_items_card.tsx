import { CreateMainItemSchema, type AttributeDimension } from '@demandpro/domain';
import { useVirtualizer } from '@tanstack/react-virtual';
import { PlusIcon, SearchIcon, TableIcon } from 'lucide-react';
import { useDeferredValue, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { blockingData, MutationError } from '../admin/blocking_errors';
import { returnFocusTo } from '../admin/dimension_dialogs';
import { TextField } from '../admin/form_fields';
import {
  attributesByName,
  searchMainItems,
  type AttributeColumn,
  type MainItemRow,
  type MainItems,
} from '../admin/main_items';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { ConfirmDialog } from './confirm_dialog';
import { NewMainItemDialog } from './new_main_item_dialog';
import { RowActions } from './row_actions';
import { ValuePicker } from './value_picker';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { FieldGroup } from '@/components/ui/field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input_group';
import { Spinner } from '@/components/ui/spinner';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { zodResolver } from '@/lib/zod_resolver';

/**
 * Admin table rows are 40 px (UI spec §10.3), 39 px plus the 1 px row border; the virtualiser
 * lays them out at that height.
 */
export const MAIN_ITEM_ROW_PX = 40;
/** The rows the table draws beyond the visible ones, so a fast scroll shows no gap. */
const OVERSCAN = 10;

export interface MainItemsCardProps {
  readonly dimension: AttributeDimension;
  readonly mainItems: MainItems;
}

type Pending =
  | {
      readonly kind: 'value';
      readonly item: MainItemRow;
      readonly attribute: AttributeColumn;
      readonly valueId: string;
    }
  | {
      readonly kind: 'rename' | 'delete';
      readonly item: MainItemRow;
      readonly trigger: HTMLElement | null;
    }
  | undefined;

/**
 * The Members tab (UI spec §10.10): "Add <main item name>", a search over codes and names, and
 * a virtualised table with one 40 px row per main item: Code, Name, one value picker per
 * attribute (by name) and the row's actions. Picking a value asks first, since the item's values
 * in every week move to the new group (D29). The table scrolls sideways inside the card.
 */
export function MainItemsCard({ dimension, mainItems }: MainItemsCardProps) {
  const endpoints = useEndpoints();
  const id = useId();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [adding, setAdding] = useState<HTMLElement | null | undefined>();
  const [pending, setPending] = useState<Pending>();
  const scroller = useRef<HTMLDivElement>(null);
  const attributes = useMemo(() => attributesByName(mainItems.attributes), [mainItems.attributes]);
  const rows = useMemo(
    () => searchMainItems(mainItems.items, deferredQuery),
    [mainItems.items, deferredQuery],
  );
  // TanStack Virtual's functions are not memoizable; this card does not use the React Compiler.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => MAIN_ITEM_ROW_PX,
    overscan: OVERSCAN,
    // Before the first layout (and in tests) the list is drawn as if 12 rows fit.
    initialRect: { width: 1024, height: MAIN_ITEM_ROW_PX * 12 },
  });
  const options = { dimensionId: dimension.id };
  const move = useAdminMutation(
    (input: { itemId: string; attributeId: string; valueId: string }) =>
      endpoints.admin.updateMainItem(dimension.id, input.itemId, {
        values: { [input.attributeId]: input.valueId },
      }),
    {
      ...options,
      onSuccess: () => {
        setPending(undefined);
        toast.success('Value changed');
      },
    },
  );
  const remove = useAdminMutation(
    (itemId: string) => endpoints.admin.deleteMainItem(dimension.id, itemId),
    {
      ...options,
      onSuccess: () => {
        setPending(undefined);
        toast.success(`${dimension.mainItem.name} deleted`);
      },
    },
  );
  const noun = dimension.mainItem.name;
  const openAdd = (event: MouseEvent<HTMLElement>): void => setAdding(event.currentTarget);
  const addButton = (
    <Button type="button" variant="outline" size="sm" onClick={openAdd}>
      <PlusIcon aria-hidden="true" />
      Add {noun}
    </Button>
  );
  const virtualRows = virtualizer.getVirtualItems();
  const before = virtualRows[0]?.start ?? 0;
  const after = virtualizer.getTotalSize() - (virtualRows.at(-1)?.end ?? 0);
  const columnCount = attributes.length + 3;

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Members
        </CardTitle>
        <CardDescription>
          Each {noun} with its value of every attribute. Values are picked from each
          attribute&apos;s list; new values come from the import.
        </CardDescription>
        <CardAction>{addButton}</CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-2">
          <InputGroup className="max-w-sm">
            <InputGroupAddon>
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              id={`${id}-search`}
              type="search"
              aria-label={`Search ${noun.toLowerCase()} by code or name`}
              placeholder="Search by code or name"
              autoComplete="off"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </InputGroup>
          <p role="status" className="text-xs text-muted-foreground tabular-nums">
            {rows.length === mainItems.items.length
              ? `${mainItems.items.length.toLocaleString()} ${mainItems.items.length === 1 ? 'main item' : 'main items'}`
              : `Showing ${rows.length.toLocaleString()} of ${mainItems.items.length.toLocaleString()}`}
          </p>
        </div>
        {mainItems.items.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <TableIcon aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>No {noun.toLowerCase()} entries yet</EmptyTitle>
              <EmptyDescription>
                Add them one by one here, or import a main items file on the Import tab.
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button type="button" onClick={openAdd}>
                <PlusIcon aria-hidden="true" />
                Add {noun}
              </Button>
            </EmptyContent>
          </Empty>
        ) : (
          <div ref={scroller} className="max-h-120 overflow-y-auto rounded-md border">
            <Table aria-label={`${noun} main items`} aria-rowcount={rows.length + 1}>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col" className="w-40">
                    Code
                  </TableHead>
                  <TableHead scope="col" className="min-w-48">
                    Name
                  </TableHead>
                  {attributes.map((attribute) => (
                    <TableHead key={attribute.id} scope="col" className="min-w-40">
                      {attribute.name}
                    </TableHead>
                  ))}
                  <TableHead scope="col" className="w-12">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {before > 0 ? (
                  <tr aria-hidden="true">
                    {/* The virtualiser's spacer: the height of the rows above the drawn ones. */}
                    <td colSpan={columnCount} style={{ height: before }} />
                  </tr>
                ) : null}
                {virtualRows.map((virtual) => {
                  const item = rows[virtual.index];
                  if (item === undefined) {
                    return null;
                  }
                  return (
                    <TableRow key={item.id} aria-rowindex={virtual.index + 2} className="h-9.75">
                      <TableCell className="py-0.5">
                        <span className="block max-w-40 truncate font-mono text-xs">
                          {item.code}
                        </span>
                      </TableCell>
                      <TableCell className="py-0.5">
                        <span className="block max-w-64 truncate">{item.name}</span>
                      </TableCell>
                      {attributes.map((attribute) => (
                        <TableCell key={attribute.id} className="max-w-56 py-0.5">
                          <ValuePicker
                            attribute={attribute}
                            valueId={item.values[attribute.id]}
                            label={`${attribute.name} of ${item.code}`}
                            onPick={(valueId) =>
                              setPending({ kind: 'value', item, attribute, valueId })
                            }
                          />
                        </TableCell>
                      ))}
                      <TableCell className="py-0.5 text-right">
                        <RowActions
                          name={item.name}
                          actions={[
                            {
                              label: 'Rename',
                              onSelect: (trigger) => setPending({ kind: 'rename', item, trigger }),
                            },
                            {
                              label: 'Delete',
                              destructive: true,
                              onSelect: (trigger) => {
                                remove.reset();
                                setPending({ kind: 'delete', item, trigger });
                              },
                            },
                          ]}
                        />
                      </TableCell>
                    </TableRow>
                  );
                })}
                {after > 0 ? (
                  <tr aria-hidden="true">
                    <td colSpan={columnCount} style={{ height: after }} />
                  </tr>
                ) : null}
                {rows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={columnCount} className="text-center text-muted-foreground">
                      No {noun.toLowerCase()} matches “{deferredQuery.trim()}”.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
      <NewMainItemDialog
        dimension={dimension}
        attributes={mainItems.attributes}
        open={adding !== undefined}
        returnFocus={adding}
        onOpenChange={(open) => setAdding(open ? adding : undefined)}
      />
      {pending?.kind === 'value' ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              move.reset();
              setPending(undefined);
            }
          }}
          title={`Move ${pending.item.code} from ${describe(pending.attribute, pending.item.values[pending.attribute.id])} to ${describe(pending.attribute, pending.valueId)}?`}
          description={`Its ${pending.attribute.name} changes, and its values in every week move with it to the new group.`}
          confirmLabel={`Move ${pending.item.code}`}
          destructive={false}
          pending={move.isPending}
          blocked={blockingData(move.error).length > 0}
          alert={<MutationError error={move.error} />}
          onConfirm={() =>
            move.mutate({
              itemId: pending.item.id,
              attributeId: pending.attribute.id,
              valueId: pending.valueId,
            })
          }
        />
      ) : null}
      {pending?.kind === 'delete' ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setPending(undefined);
            }
          }}
          title={`Delete ${noun} ${pending.item.name}?`}
          description={`${pending.item.code} and its intersections will be deleted. Values stored for it block the delete. This cannot be undone.`}
          confirmLabel={`Delete ${noun}`}
          returnFocus={pending.trigger}
          pending={remove.isPending}
          blocked={blockingData(remove.error).length > 0}
          alert={<MutationError error={remove.error} />}
          onConfirm={() => remove.mutate(pending.item.id)}
        />
      ) : null}
      {pending?.kind === 'rename' ? (
        <RenameMainItemDialog
          dimensionId={dimension.id}
          noun={noun}
          item={pending.item}
          returnFocus={pending.trigger}
          onClose={() => setPending(undefined)}
        />
      ) : null}
    </Card>
  );
}

/** A value's description, or `-` for a value the list does not have. */
function describe(attribute: AttributeColumn, valueId: string | undefined): string {
  return attribute.byId.get(valueId ?? attribute.blankId ?? '')?.description ?? '-';
}

const RenameSchema = z.object({ name: CreateMainItemSchema.shape.name });
type RenameForm = z.infer<typeof RenameSchema>;

/** Rename a main item (UI spec §10.6): one `Field` in a `Dialog`; the code never changes. */
function RenameMainItemDialog({
  dimensionId,
  noun,
  item,
  returnFocus,
  onClose,
}: {
  dimensionId: string;
  noun: string;
  item: MainItemRow;
  returnFocus: HTMLElement | null;
  onClose: () => void;
}) {
  const endpoints = useEndpoints();
  const rename = useAdminMutation(
    (body: RenameForm) => endpoints.admin.updateMainItem(dimensionId, item.id, body),
    { dimensionId, onSuccess: onClose },
  );
  const form = useForm<RenameForm, unknown, RenameForm>({
    resolver: zodResolver(RenameSchema),
    mode: 'onBlur',
    defaultValues: { name: item.name },
  });
  const submit = form.handleSubmit((body) => rename.mutate(body));
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename {item.name}</DialogTitle>
            <DialogDescription>
              The {noun} keeps its code, {item.code}, and its values.
            </DialogDescription>
          </DialogHeader>
          <MutationError error={rename.error} />
          <FieldGroup className="gap-4">
            <TextField control={form.control} name="name" label={`${noun} name`} />
          </FieldGroup>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={rename.isPending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={rename.isPending}>
              {rename.isPending ? <Spinner aria-hidden="true" /> : null}
              Rename {noun}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
