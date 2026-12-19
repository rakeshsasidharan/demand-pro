import { CreateMemberSchema, type CompactMembers, type Dimension } from '@demandpro/domain';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ListTreeIcon,
  MousePointerClickIcon,
  PlusIcon,
  SearchIcon,
  SearchXIcon,
  XIcon,
} from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { RowActions, type RowAction } from '../components/row_actions';
import { AttributeGrid } from './attribute_grid';
import { blockingData, MutationError } from './blocking_errors';
import { plural, returnFocusTo } from './dimension_dialogs';
import {
  buildMemberTree,
  flattenTree,
  isDescendant,
  parentIds,
  pathOf,
  searchTree,
  validNewParents,
  visibleWindow,
  type MemberTree,
  type TreeMember,
} from './member_tree';
import { useAdminMutation } from './use_admin_mutation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button_group';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input_group';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native_select';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { zodResolver } from '@/lib/zod_resolver';

/** Member tree rows are 32 px (UI spec §10.3). */
export const ROW_HEIGHT = 32;
/** Each level of the tree is indented this much. */
const INDENT = 20;
/** The scroll container is this tall at most (`max-h-120`); the rendered window follows it. */
const VIEWPORT_HEIGHT = 480;

interface PendingMove {
  member: TreeMember;
  newParent: TreeMember;
}

/** The one dialog open at a time; dialogs never stack (UI spec §10.7). */
type OpenDialog =
  | { kind: 'add'; parentId: string }
  | { kind: 'move'; memberId: string }
  | { kind: 'confirm-move'; move: PendingMove }
  | { kind: 'delete'; member: TreeMember };

/**
 * The Members tab (UI spec §10.10): the tree card, with a search, Expand and Collapse all, and
 * virtualized 32 px rows whose actions sit in `RowActions`; beside it the attributes card of the
 * selected member. Re-parenting is by drag or by Move…, always after a `ConfirmDialog`.
 */
export function MemberTreeEditor({
  dimension,
  members,
}: {
  dimension: Dimension;
  members: CompactMembers;
}) {
  const endpoints = useEndpoints();
  const tree = useMemo(() => buildMemberTree(members), [members]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [renaming, setRenaming] = useState<{ id: string; name: string } | undefined>();
  const [dialog, setDialog] = useState<OpenDialog | undefined>();
  const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(null);
  const [cascade, setCascade] = useState(false);
  const [dragId, setDragId] = useState<string | undefined>();
  const [scrollTop, setScrollTop] = useState(0);
  const rowElements = useRef(new Map<string, HTMLElement>());

  const options = { dimensionId: dimension.id };
  const rename = useAdminMutation(
    (input: { id: string; name: string }) =>
      endpoints.admin.updateMember(dimension.id, input.id, { name: input.name }),
    { ...options, onSuccess: () => stopRenaming() },
  );
  const reparent = useAdminMutation(
    (move: PendingMove) =>
      endpoints.admin.updateMember(dimension.id, move.member.id, { parentId: move.newParent.id }),
    { ...options, onSuccess: () => setDialog(undefined) },
  );
  const remove = useAdminMutation(
    (input: { id: string; cascade: boolean }) =>
      endpoints.admin.deleteMember(dimension.id, input.id, input.cascade),
    {
      ...options,
      onSuccess: () => {
        setDialog(undefined);
        setSelectedId(undefined);
      },
    },
  );

  const searching = search.trim() !== '';
  const rows = useMemo(
    () => (searching ? searchTree(tree, search) : flattenTree(tree, expanded)),
    [tree, expanded, search, searching],
  );
  const { start, end } = visibleWindow(scrollTop, VIEWPORT_HEIGHT, ROW_HEIGHT, rows.length);
  const selected = selectedId === undefined ? undefined : tree.byId.get(selectedId);
  const leafLevelIndex = dimension.levels.length;
  const memberCount = Math.max(0, tree.byId.size - (tree.rootId === undefined ? 0 : 1));
  const levelName = (levelIndex: number): string =>
    dimension.levels[levelIndex - 1]?.name ?? 'Member';
  const canAddTopLevel = tree.rootId !== undefined && leafLevelIndex >= 1;

  function open(next: OpenDialog, trigger: HTMLElement | null): void {
    setReturnFocus(trigger);
    setDialog(next);
  }

  function menuButtonOf(memberId: string): HTMLElement | null {
    return (
      rowElements.current.get(memberId)?.querySelector<HTMLElement>('[aria-haspopup="menu"]') ??
      null
    );
  }

  /** Ends the inline rename; focus goes back to the row's menu button (UI spec §10.6). */
  function stopRenaming(): void {
    const memberId = renaming?.id;
    setRenaming(undefined);
    rename.reset();
    if (memberId !== undefined) {
      requestAnimationFrame(() => menuButtonOf(memberId)?.focus());
    }
  }

  function toggle(id: string): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }

  function proposeMove(member: TreeMember, newParentId: string, trigger: HTMLElement | null): void {
    const newParent = tree.byId.get(newParentId);
    if (newParent === undefined || newParent.id === member.parentId) {
      return;
    }
    if (!validNewParents(tree, member.id).some((parent) => parent.id === newParent.id)) {
      return;
    }
    reparent.reset();
    open({ kind: 'confirm-move', move: { member, newParent } }, trigger);
  }

  function actionsFor(member: TreeMember): RowAction[] {
    const actions: RowAction[] = [];
    if (member.levelIndex < leafLevelIndex) {
      actions.push({
        label: `Add ${levelName(member.levelIndex + 1)}`,
        onSelect: (trigger) => open({ kind: 'add', parentId: member.id }, trigger),
      });
    }
    actions.push({
      label: 'Rename',
      onSelect: () => {
        rename.reset();
        setRenaming({ id: member.id, name: member.name });
      },
    });
    if (validNewParents(tree, member.id).length > 0) {
      actions.push({
        label: 'Move…',
        onSelect: (trigger) => open({ kind: 'move', memberId: member.id }, trigger),
      });
    }
    actions.push({
      label: 'Delete',
      destructive: true,
      onSelect: (trigger) => {
        remove.reset();
        setCascade(false);
        open({ kind: 'delete', member }, trigger);
      },
    });
    return actions;
  }

  const addMember = (
    <Button
      variant="outline"
      size="sm"
      onClick={(event) => open({ kind: 'add', parentId: tree.rootId ?? '' }, event.currentTarget)}
    >
      <PlusIcon aria-hidden="true" />
      Add member
    </Button>
  );

  return (
    // Two columns only when the content area (not the viewport) has room for both: with the
    // sidebar open at 1024 px the tree would be too narrow, so the panel moves below it.
    <div className="@container">
      <div className="grid items-start gap-6 @3xl:grid-cols-[minmax(0,1fr)_22rem]">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle role="heading" aria-level={2}>
              Members
            </CardTitle>
            <CardDescription>
              {plural(memberCount, 'member')} below All. Drag a member onto another parent at the
              same level to move it, or choose Move… in its menu.
            </CardDescription>
            {canAddTopLevel ? <CardAction>{addMember}</CardAction> : null}
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <MutationError error={rename.error} />
            <div className="flex flex-wrap items-center gap-2">
              <InputGroup className="max-w-sm">
                <InputGroupAddon>
                  <SearchIcon aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  type="search"
                  aria-label="Search members"
                  placeholder="Search members"
                  autoComplete="off"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setScrollTop(0);
                  }}
                />
              </InputGroup>
              <ButtonGroup>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => setExpanded(parentIds(tree))}
                  disabled={tree.byId.size <= 1 || searching}
                >
                  Expand all
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  type="button"
                  onClick={() => setExpanded(new Set())}
                  disabled={searching}
                >
                  Collapse all
                </Button>
              </ButtonGroup>
            </div>
            {memberCount === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ListTreeIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No members yet</EmptyTitle>
                  <EmptyDescription>
                    Add one, or import a CSV file on the Import tab.
                  </EmptyDescription>
                </EmptyHeader>
                {canAddTopLevel ? <EmptyContent>{addMember}</EmptyContent> : null}
              </Empty>
            ) : rows.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <SearchXIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No matches</EmptyTitle>
                  <EmptyDescription>
                    No member name or code contains “{search.trim()}”.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : (
              <div
                className="max-h-120 overflow-y-auto rounded-md border"
                onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
              >
                <div
                  role="tree"
                  aria-label={`${dimension.name} members`}
                  className="relative"
                  style={{ height: rows.length * ROW_HEIGHT }}
                >
                  {rows.slice(start, end).map((row, offset) => {
                    const { member } = row;
                    const index = start + offset;
                    const isSelected = member.id === selectedId;
                    const renamingThis = renaming?.id === member.id;
                    return (
                      <div
                        key={member.id}
                        ref={(element) => {
                          if (element === null) {
                            rowElements.current.delete(member.id);
                          } else {
                            rowElements.current.set(member.id, element);
                          }
                        }}
                        role="treeitem"
                        aria-level={row.depth + 1}
                        aria-selected={isSelected}
                        {...(row.hasChildren ? { 'aria-expanded': row.expanded } : {})}
                        className={cn(
                          'group/row absolute inset-x-0 flex items-center gap-2 pr-2 text-sm',
                          isSelected ? 'bg-accent text-accent-foreground' : 'hover:bg-muted/50',
                        )}
                        style={{
                          top: index * ROW_HEIGHT,
                          height: ROW_HEIGHT,
                          paddingLeft: row.depth * INDENT,
                        }}
                        draggable={!renamingThis}
                        onDragStart={(event) => {
                          setDragId(member.id);
                          event.dataTransfer.setData('text/plain', member.id);
                          event.dataTransfer.effectAllowed = 'move';
                        }}
                        onDragEnd={() => setDragId(undefined)}
                        onDragOver={(event) => {
                          const dragged = dragId === undefined ? undefined : tree.byId.get(dragId);
                          if (
                            dragged !== undefined &&
                            validNewParents(tree, dragged.id).some(
                              (parent) => parent.id === member.id,
                            )
                          ) {
                            event.preventDefault();
                          }
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          const dragged = dragId === undefined ? undefined : tree.byId.get(dragId);
                          setDragId(undefined);
                          if (dragged !== undefined && !isDescendant(tree, member.id, dragged.id)) {
                            proposeMove(dragged, member.id, menuButtonOf(dragged.id));
                          }
                        }}
                      >
                        {row.hasChildren ? (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            type="button"
                            aria-label={`${row.expanded ? 'Collapse' : 'Expand'} ${member.name}`}
                            disabled={searching}
                            onClick={() => toggle(member.id)}
                          >
                            {row.expanded ? (
                              <ChevronDownIcon aria-hidden="true" />
                            ) : (
                              <ChevronRightIcon aria-hidden="true" />
                            )}
                          </Button>
                        ) : (
                          <span className="size-8 shrink-0" aria-hidden="true" />
                        )}
                        {renamingThis ? (
                          <form
                            className="min-w-0 flex-1"
                            onSubmit={(event) => {
                              event.preventDefault();
                              if (renaming.name.trim() !== '') {
                                rename.mutate({ id: member.id, name: renaming.name.trim() });
                              }
                            }}
                          >
                            <InputGroup className="h-7">
                              <InputGroupInput
                                autoFocus
                                onFocus={(event) => event.currentTarget.select()}
                                aria-label={`New name for ${member.name}`}
                                autoComplete="off"
                                value={renaming.name}
                                onChange={(event) =>
                                  setRenaming({ id: member.id, name: event.target.value })
                                }
                                onKeyDown={(event) => {
                                  if (event.key === 'Escape') {
                                    event.preventDefault();
                                    stopRenaming();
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
                                      disabled={rename.isPending || renaming.name.trim() === ''}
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
                                      onClick={stopRenaming}
                                    >
                                      <XIcon aria-hidden="true" />
                                    </InputGroupButton>
                                  </TooltipTrigger>
                                  <TooltipContent>Cancel rename</TooltipContent>
                                </Tooltip>
                              </InputGroupAddon>
                            </InputGroup>
                          </form>
                        ) : (
                          <>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 min-w-20 shrink justify-start px-2 font-normal"
                                  aria-label={`Select ${member.name}`}
                                  aria-pressed={isSelected}
                                  onClick={() => setSelectedId(member.id)}
                                  onDoubleClick={() => {
                                    rename.reset();
                                    setRenaming({ id: member.id, name: member.name });
                                  }}
                                >
                                  <span className="truncate">{member.name}</span>
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent>{pathOf(tree, member.id)}</TooltipContent>
                            </Tooltip>
                            <span className="max-w-32 min-w-0 shrink-[4] truncate font-mono text-xs text-muted-foreground">
                              {member.code}
                            </span>
                            <Badge variant="secondary" className="shrink-0">
                              {levelName(member.levelIndex)}
                            </Badge>
                          </>
                        )}
                        <div
                          className={cn(
                            'ml-auto shrink-0 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 has-[[data-state=open]]:opacity-100',
                            isSelected && 'opacity-100',
                          )}
                        >
                          <RowActions name={member.name} actions={actionsFor(member)} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {selected === undefined ? (
          <Card>
            <CardContent>
              <Empty className="p-4">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <MousePointerClickIcon aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>Select a member</EmptyTitle>
                  <EmptyDescription>Its attributes appear here.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            </CardContent>
          </Card>
        ) : (
          <AttributeGrid key={selected.id} dimensionId={dimension.id} member={selected} />
        )}

        {dialog?.kind === 'add' ? (
          <AddMemberDialog
            dimension={dimension}
            tree={tree}
            parentId={dialog.parentId}
            levelName={levelName((tree.byId.get(dialog.parentId)?.levelIndex ?? 0) + 1)}
            returnFocus={returnFocus}
            onClose={() => setDialog(undefined)}
            onCreated={() => {
              setExpanded((current) => new Set(current).add(dialog.parentId));
              setDialog(undefined);
            }}
          />
        ) : null}

        {dialog?.kind === 'move' ? (
          <MoveMemberDialog
            tree={tree}
            memberId={dialog.memberId}
            returnFocus={returnFocus}
            onClose={() => setDialog(undefined)}
            onChoose={(member, parentId) => proposeMove(member, parentId, returnFocus)}
          />
        ) : null}

        {dialog?.kind === 'confirm-move' ? (
          <ConfirmDialog
            open
            onOpenChange={(next) => {
              if (!next) {
                setDialog(undefined);
              }
            }}
            title={`Move ${dialog.move.member.name}?`}
            description={`Move ${pathOf(tree, dialog.move.member.id)} under ${pathOf(tree, dialog.move.newParent.id)}. Totals of both parents are recalculated.`}
            confirmLabel="Move member"
            destructive={false}
            returnFocus={returnFocus}
            pending={reparent.isPending}
            blocked={blockingData(reparent.error).length > 0}
            alert={<MutationError error={reparent.error} />}
            onConfirm={() => reparent.mutate(dialog.move)}
          />
        ) : null}

        {dialog?.kind === 'delete' ? (
          <DeleteMemberDialog
            tree={tree}
            member={dialog.member}
            cascade={cascade}
            onCascadeChange={setCascade}
            returnFocus={returnFocus}
            pending={remove.isPending}
            error={remove.error}
            onClose={() => setDialog(undefined)}
            onConfirm={() => remove.mutate({ id: dialog.member.id, cascade })}
          />
        ) : null}
      </div>
    </div>
  );
}

export function countDescendants(tree: MemberTree, id: string): number {
  const member = tree.byId.get(id);
  return (member?.childIds ?? []).reduce(
    (total, childId) => total + 1 + countDescendants(tree, childId),
    0,
  );
}

const NewMemberFormSchema = z.object({
  code: CreateMemberSchema.shape.code,
  name: CreateMemberSchema.shape.name,
});
type NewMemberForm = z.input<typeof NewMemberFormSchema>;
type NewMember = z.output<typeof NewMemberFormSchema>;

/** A new member under `parentId`, at the level below it, in a `Dialog` (UI spec §10.5). */
function AddMemberDialog({
  dimension,
  tree,
  parentId,
  levelName,
  returnFocus,
  onClose,
  onCreated,
}: {
  dimension: Dimension;
  tree: MemberTree;
  parentId: string;
  levelName: string;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  onCreated: () => void;
}) {
  const endpoints = useEndpoints();
  const id = useId();
  const create = useAdminMutation(
    (body: NewMember) => endpoints.admin.createMember(dimension.id, { parentId, ...body }),
    { dimensionId: dimension.id, onSuccess: onCreated },
  );
  const form = useForm<NewMemberForm, unknown, NewMember>({
    resolver: zodResolver(NewMemberFormSchema),
    mode: 'onBlur',
    defaultValues: { code: '', name: '' },
  });
  const pending = create.isPending;
  const submit = form.handleSubmit((body) => create.mutate(body));
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !pending) {
          onClose();
        }
      }}
    >
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New {levelName}</DialogTitle>
            <DialogDescription>Under {pathOf(tree, parentId)}.</DialogDescription>
          </DialogHeader>
          <MutationError error={create.error} />
          <FieldGroup className="gap-4">
            <Controller
              name="code"
              control={form.control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={`${id}-code`}>Member code</FieldLabel>
                  <Input
                    {...field}
                    id={`${id}-code`}
                    autoComplete="off"
                    aria-invalid={fieldState.invalid}
                  />
                  <FieldError errors={[fieldState.error]} />
                </Field>
              )}
            />
            <Controller
              name="name"
              control={form.control}
              render={({ field, fieldState }) => (
                <Field data-invalid={fieldState.invalid}>
                  <FieldLabel htmlFor={`${id}-name`}>Member name</FieldLabel>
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
          </FieldGroup>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending ? <Spinner aria-hidden="true" /> : null}
              Create member
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The keyboard route to re-parenting: pick the new parent in a `Dialog`, which then gives way to
 * the move confirmation.
 */
function MoveMemberDialog({
  tree,
  memberId,
  returnFocus,
  onClose,
  onChoose,
}: {
  tree: MemberTree;
  memberId: string;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  onChoose: (member: TreeMember, parentId: string) => void;
}) {
  const id = useId();
  const member = tree.byId.get(memberId);
  const parents = member === undefined ? [] : validNewParents(tree, member.id);
  const [parentId, setParentId] = useState(parents[0]?.id ?? '');
  if (member === undefined) {
    return null;
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
    >
      <DialogContent onCloseAutoFocus={returnFocusTo(returnFocus)}>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onChoose(member, parentId);
          }}
        >
          <DialogHeader>
            <DialogTitle>Move {member.name}</DialogTitle>
            <DialogDescription>
              The new parent must be at the same level as {pathOf(tree, member.parentId ?? '')}.
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor={`${id}-parent`}>New parent</FieldLabel>
            <NativeSelect
              id={`${id}-parent`}
              className="w-full"
              value={parentId}
              onChange={(event) => setParentId(event.target.value)}
            >
              {parents.map((parent) => (
                <NativeSelectOption key={parent.id} value={parent.id}>
                  {pathOf(tree, parent.id)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={parentId === ''}>
              Choose parent
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Delete a member through `ConfirmDialog`, optionally with its descendants (cascade). */
function DeleteMemberDialog({
  tree,
  member,
  cascade,
  onCascadeChange,
  returnFocus,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  tree: MemberTree;
  member: TreeMember;
  cascade: boolean;
  onCascadeChange: (cascade: boolean) => void;
  returnFocus: HTMLElement | null;
  pending: boolean;
  error: unknown;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const id = useId();
  const descendants = countDescendants(tree, member.id);
  const description =
    descendants === 0
      ? `${member.name} and its values will be deleted. This cannot be undone.`
      : cascade
        ? `${member.name}, its ${plural(descendants, 'descendant')} and their values will be deleted. This cannot be undone.`
        : `${member.name} has ${plural(descendants, 'descendant')}; the server refuses the delete while they remain, unless they are deleted too.`;
  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
      title={`Delete member ${member.name}?`}
      description={description}
      confirmLabel="Delete member"
      returnFocus={returnFocus}
      pending={pending}
      blocked={blockingData(error).length > 0}
      alert={<MutationError error={error} />}
      onConfirm={onConfirm}
    >
      {descendants > 0 ? (
        <Field orientation="horizontal">
          <Checkbox
            id={`${id}-cascade`}
            checked={cascade}
            disabled={pending}
            onCheckedChange={(checked) => onCascadeChange(checked === true)}
          />
          <FieldLabel htmlFor={`${id}-cascade`} className="font-normal">
            Also delete its {plural(descendants, 'descendant')}
          </FieldLabel>
        </Field>
      ) : null}
    </ConfirmDialog>
  );
}
