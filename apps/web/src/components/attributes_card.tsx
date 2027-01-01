import {
  CreateAttributeSchema,
  MAX_ATTRIBUTES_PER_DIMENSION,
  type Attribute,
  type AttributeDimension,
} from '@demandpro/domain';
import { CheckIcon, PlusIcon, XIcon } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { blockingData, MutationError } from '../admin/blocking_errors';
import { plural } from '../admin/dimension_dialogs';
import { attributesByName, type MainItems } from '../admin/main_items';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { ConfirmDialog } from './confirm_dialog';
import { RowActions } from './row_actions';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input_group';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface AttributesCardProps {
  readonly dimension: AttributeDimension;
  /** The main items and value lists; undefined while they load. */
  readonly mainItems: MainItems | undefined;
}

/** The row being renamed: the main item (by its attribute id) or one attribute. */
type Editing = { readonly id: string; readonly name: string } | undefined;

/**
 * The Attributes tab (UI spec §10.10): the main item first, then the attributes by name (they
 * have no order, D27), each renamed inline (§10.6) and deleted through `ConfirmDialog`. The
 * server refuses to delete an attribute a worksheet groups by and names the worksheets (D16). A
 * new attribute is added from the footer, up to {@link MAX_ATTRIBUTES_PER_DIMENSION}.
 */
export function AttributesCard({ dimension, mainItems }: AttributesCardProps) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const id = useId();
  const [editing, setEditing] = useState<Editing>();
  const [deleting, setDeleting] = useState<
    { attribute: Attribute; trigger: HTMLButtonElement | null } | undefined
  >();
  const [draft, setDraft] = useState({ code: '', name: '' });
  const [draftError, setDraftError] = useState<string | undefined>();
  const list = useRef<HTMLDivElement>(null);
  const options = { dimensionId: dimension.id };
  const mainItemId = dimension.mainItem.attributeId;

  const add = useAdminMutation(
    (body: { code: string; name: string }) => endpoints.admin.createAttribute(dimension.id, body),
    { ...options, onSuccess: () => setDraft({ code: '', name: '' }) },
  );
  const rename = useAdminMutation(
    (input: { id: string; name: string }) =>
      input.id === mainItemId
        ? endpoints.admin.updateAttributeDimension(dimension.id, { mainItemName: input.name })
        : endpoints.admin.updateAttribute(dimension.id, input.id, { name: input.name }),
    { ...options, onSuccess: () => stopEditing() },
  );
  const remove = useAdminMutation(
    (attributeId: string) => endpoints.admin.deleteAttribute(dimension.id, attributeId),
    { ...options, onSuccess: () => setDeleting(undefined) },
  );
  const atMaximum = dimension.attributes.length >= MAX_ATTRIBUTES_PER_DIMENSION;
  const itemCount = mainItems?.items.length;
  const valueCounts = new Map(
    (mainItems?.attributes ?? []).map((attribute) => [attribute.id, attribute.values.length]),
  );

  /** Ends the inline rename and gives focus back to the row's menu button (§10.6). */
  function stopEditing(): void {
    const rowId = editing?.id;
    setEditing(undefined);
    rename.reset();
    if (rowId !== undefined) {
      requestAnimationFrame(() =>
        list.current
          ?.querySelector<HTMLElement>(
            `[data-row-id="${CSS.escape(rowId)}"] [aria-haspopup="menu"]`,
          )
          ?.focus(),
      );
    }
  }

  function startEditing(rowId: string, name: string): void {
    rename.reset();
    setEditing({ id: rowId, name });
  }

  function submitAdd(event: FormEvent): void {
    event.preventDefault();
    const parsed = CreateAttributeSchema.safeParse(draft);
    if (!parsed.success) {
      setDraftError('Enter a code and a name for the attribute.');
      return;
    }
    setDraftError(undefined);
    add.mutate(parsed.data);
  }

  const renameRow = (rowId: string, label: string) => (
    <form
      className="min-w-0 flex-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (editing !== undefined && editing.name.trim() !== '') {
          rename.mutate({ id: rowId, name: editing.name.trim() });
        }
      }}
    >
      <InputGroup>
        <InputGroupInput
          autoFocus
          onFocus={(event) => event.currentTarget.select()}
          aria-label={`Name of ${label}`}
          autoComplete="off"
          value={editing?.name ?? ''}
          onChange={(event) => setEditing({ id: rowId, name: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              stopEditing();
            }
          }}
        />
        <InputGroupAddon align="inline-end">
          <Tooltip>
            <TooltipTrigger asChild>
              <InputGroupButton
                type="submit"
                size="icon-xs"
                aria-label="Save name"
                disabled={rename.isPending || (editing?.name.trim() ?? '') === ''}
              >
                {rename.isPending ? (
                  <Spinner aria-hidden="true" />
                ) : (
                  <CheckIcon aria-hidden="true" />
                )}
              </InputGroupButton>
            </TooltipTrigger>
            <TooltipContent>Save name</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <InputGroupButton
                size="icon-xs"
                aria-label="Cancel rename"
                disabled={rename.isPending}
                onClick={stopEditing}
              >
                <XIcon aria-hidden="true" />
              </InputGroupButton>
            </TooltipTrigger>
            <TooltipContent>Cancel rename</TooltipContent>
          </Tooltip>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );

  const deletingItems =
    itemCount === undefined
      ? `Every ${dimension.mainItem.name}`
      : plural(itemCount, dimension.mainItem.name.toLowerCase());

  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Attributes
        </CardTitle>
        <CardDescription>
          Properties of each {dimension.mainItem.name}. Worksheets group rows by them in any order.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <MutationError error={add.error ?? rename.error} />
        <ItemGroup ref={list} aria-label="Attributes" className="gap-2">
          <Item
            role="listitem"
            variant="outline"
            size="sm"
            className="h-18 flex-nowrap"
            data-row-id={mainItemId}
          >
            {editing?.id === mainItemId ? (
              renameRow(mainItemId, dimension.mainItem.name)
            ) : (
              <ItemContent className="min-w-0">
                <ItemTitle className="w-full min-w-0">
                  <span className="min-w-0 truncate">{dimension.mainItem.name}</span>
                  <Badge variant="secondary">Main item</Badge>
                </ItemTitle>
                <ItemDescription className="truncate">
                  {itemCount === undefined
                    ? 'Counting main items…'
                    : plural(itemCount, 'main item')}
                </ItemDescription>
              </ItemContent>
            )}
            <ItemActions>
              <RowActions
                name={dimension.mainItem.name}
                actions={[
                  {
                    label: 'Rename',
                    onSelect: () => startEditing(mainItemId, dimension.mainItem.name),
                  },
                ]}
              />
            </ItemActions>
          </Item>
          {attributesByName(dimension.attributes).map((attribute) => {
            const values = valueCounts.get(attribute.id);
            return (
              <Item
                key={attribute.id}
                role="listitem"
                variant="outline"
                size="sm"
                className="h-18 flex-nowrap"
                data-row-id={attribute.id}
              >
                {editing?.id === attribute.id ? (
                  renameRow(attribute.id, attribute.name)
                ) : (
                  <ItemContent className="min-w-0">
                    <ItemTitle className="w-full min-w-0">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="min-w-0 truncate">{attribute.name}</span>
                        </TooltipTrigger>
                        <TooltipContent>{attribute.name}</TooltipContent>
                      </Tooltip>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">
                        {attribute.code}
                      </span>
                    </ItemTitle>
                    <ItemDescription className="truncate">
                      {values === undefined ? 'Counting values…' : plural(values, 'value')}
                    </ItemDescription>
                  </ItemContent>
                )}
                <ItemActions>
                  <RowActions
                    name={attribute.name}
                    actions={[
                      {
                        label: 'Rename',
                        onSelect: () => startEditing(attribute.id, attribute.name),
                      },
                      {
                        label: 'Edit values',
                        onSelect: () =>
                          void navigate(
                            `/admin/dimensions/${encodeURIComponent(dimension.id)}/attributes/${encodeURIComponent(attribute.id)}`,
                          ),
                      },
                      {
                        label: 'Delete',
                        destructive: true,
                        onSelect: (trigger) => {
                          remove.reset();
                          setDeleting({ attribute, trigger });
                        },
                      },
                    ]}
                  />
                </ItemActions>
              </Item>
            );
          })}
        </ItemGroup>
      </CardContent>
      <CardFooter>
        <form onSubmit={submitAdd} noValidate aria-label="Add attribute" className="w-full">
          <Field data-disabled={atMaximum} data-invalid={draftError !== undefined}>
            <FieldLabel htmlFor={`${id}-name`} className="sr-only">
              New attribute name
            </FieldLabel>
            <div className="flex max-w-xl items-center gap-2">
              <Input
                aria-label="New attribute code"
                placeholder="Code"
                autoComplete="off"
                className="w-40 shrink-0"
                value={draft.code}
                disabled={atMaximum}
                aria-invalid={draftError !== undefined && draft.code.trim() === ''}
                onChange={(event) => setDraft({ ...draft, code: event.target.value })}
              />
              <InputGroup>
                <InputGroupInput
                  id={`${id}-name`}
                  placeholder="Name"
                  autoComplete="off"
                  value={draft.name}
                  disabled={atMaximum}
                  aria-invalid={draftError !== undefined && draft.name.trim() === ''}
                  onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton type="submit" size="sm" disabled={atMaximum || add.isPending}>
                    {add.isPending ? (
                      <Spinner aria-hidden="true" />
                    ) : (
                      <PlusIcon aria-hidden="true" />
                    )}
                    Add attribute
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </div>
            {draftError === undefined ? null : <FieldError>{draftError}</FieldError>}
            {atMaximum ? (
              <FieldDescription>
                A dimension can have at most {MAX_ATTRIBUTES_PER_DIMENSION} attributes.
              </FieldDescription>
            ) : (
              <FieldDescription>
                Every {dimension.mainItem.name} starts with the blank value - for a new attribute.
              </FieldDescription>
            )}
          </Field>
        </form>
      </CardFooter>
      {deleting === undefined ? null : (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setDeleting(undefined);
            }
          }}
          title={`Delete attribute ${deleting.attribute.name}?`}
          description={`${deletingItems} lose their ${deleting.attribute.name} value. Worksheets that group by it block the delete. This cannot be undone.`}
          confirmLabel="Delete attribute"
          returnFocus={deleting.trigger}
          pending={remove.isPending}
          blocked={blockingData(remove.error).length > 0}
          alert={<MutationError error={remove.error} />}
          onConfirm={() => remove.mutate(deleting.attribute.id)}
        >
          {blockingData(remove.error).length > 0 ? (
            <p className="text-sm text-muted-foreground">
              Remove {deleting.attribute.name} from these worksheets&apos; rows first.
            </p>
          ) : null}
        </ConfirmDialog>
      )}
    </Card>
  );
}
