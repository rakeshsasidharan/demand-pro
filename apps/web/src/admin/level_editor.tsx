import { MAX_DIMENSION_LEVELS, type Dimension, type DimensionLevel } from '@demandpro/domain';
import { CheckIcon, GripVerticalIcon, PlusIcon, XIcon } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { RowActions } from '../components/row_actions';
import { blockingData, MutationError } from './blocking_errors';
import { plural } from './dimension_dialogs';
import { useAdminMutation } from './use_admin_mutation';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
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
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export interface LevelEditorProps {
  readonly dimension: Dimension;
  /** Members per level, indexed like a member's `levelIndex` (1 is the first level). */
  readonly counts?: readonly number[];
  /** The time dimension's levels are generated: listed, never edited. */
  readonly readOnly?: boolean;
}

/**
 * The Levels card (UI spec §10.10): one `Item` per level, top to leaf, renamed inline (§10.6) and
 * deleted through `ConfirmDialog`; a new leaf level is added from the footer. Levels are
 * reordered by dragging a row or with Move up / Move down in its menu; the server refuses a move
 * that would change the depth of a level that holds members (D16) and the list of them is shown.
 */
export function LevelEditor({ dimension, counts, readOnly = false }: LevelEditorProps) {
  const endpoints = useEndpoints();
  const id = useId();
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | undefined>();
  const [deleting, setDeleting] = useState<
    { level: DimensionLevel; trigger: HTMLButtonElement | null } | undefined
  >();
  const [dragging, setDragging] = useState<string | undefined>();
  const [dropTarget, setDropTarget] = useState<string | undefined>();
  const [moved, setMoved] = useState('');
  const rows = useRef(new Map<string, HTMLElement>());
  const options = { dimensionId: dimension.id };
  const add = useAdminMutation((name: string) => endpoints.admin.addLevel(dimension.id, { name }), {
    ...options,
    onSuccess: () => setNewName(''),
  });
  const rename = useAdminMutation(
    (input: { id: string; name: string }) =>
      endpoints.admin.renameLevel(dimension.id, input.id, input.name),
    { ...options, onSuccess: () => stopEditing() },
  );
  const remove = useAdminMutation(
    (levelId: string) => endpoints.admin.deleteLevel(dimension.id, levelId),
    { ...options, onSuccess: () => setDeleting(undefined) },
  );
  const announcement = useRef('');
  const reorder = useAdminMutation(
    (levelIds: string[]) => endpoints.admin.reorderLevels(dimension.id, { levelIds }),
    { ...options, onSuccess: () => setMoved(announcement.current) },
  );
  const atMaximum = dimension.levels.length >= MAX_DIMENSION_LEVELS;
  const leafId = dimension.levels.at(-1)?.id;
  const canReorder = !readOnly && dimension.levels.length > 1;

  /** Ends the inline rename and gives focus back to the row's menu button (§10.6). */
  function stopEditing(): void {
    const levelId = editing?.id;
    setEditing(undefined);
    rename.reset();
    if (levelId !== undefined) {
      requestAnimationFrame(() =>
        rows.current.get(levelId)?.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus(),
      );
    }
  }

  /** Moves a level to a new position (zero-based) with the keyboard menu or by dropping it. */
  function moveLevel(levelId: string, to: number): void {
    const from = dimension.levels.findIndex((level) => level.id === levelId);
    const level = dimension.levels[from];
    if (level === undefined || from === to || to < 0 || to >= dimension.levels.length) {
      return;
    }
    const ids = dimension.levels.map((candidate) => candidate.id);
    ids.splice(from, 1);
    ids.splice(to, 0, levelId);
    setMoved('');
    reorder.reset();
    announcement.current = `${level.name} moved to level ${to + 1} of ${ids.length}`;
    reorder.mutate(ids);
  }

  function endDrag(): void {
    setDragging(undefined);
    setDropTarget(undefined);
  }

  function submitAdd(event: FormEvent): void {
    event.preventDefault();
    if (newName.trim() !== '' && !atMaximum) {
      add.mutate(newName.trim());
    }
  }

  function memberCount(index: number): string | undefined {
    const count = counts?.[index + 1];
    return count === undefined ? undefined : plural(count, 'member');
  }

  return (
    <Card className="max-w-3xl">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Levels
        </CardTitle>
        <CardDescription>
          Top to leaf. The root member All sits above the first level.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <MutationError error={add.error ?? rename.error ?? reorder.error} />
        <p role="status" className="sr-only">
          {moved}
        </p>
        <ItemGroup aria-label="Levels, top to leaf" className="gap-2">
          {dimension.levels.map((level, index) => (
            <Item
              key={level.id}
              role="listitem"
              variant="outline"
              size="sm"
              className={cn(
                'h-18 flex-nowrap',
                dragging === level.id && 'opacity-50',
                dropTarget === level.id && dragging !== level.id && 'ring-2 ring-ring',
              )}
              draggable={canReorder && editing === undefined && !reorder.isPending}
              onDragStart={(event) => {
                setDragging(level.id);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', level.id);
              }}
              onDragOver={(event) => {
                if (dragging !== undefined && dragging !== level.id) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTarget(level.id);
                }
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragging !== undefined) {
                  moveLevel(dragging, index);
                }
                endDrag();
              }}
              onDragEnd={endDrag}
              ref={(element) => {
                if (element === null) {
                  rows.current.delete(level.id);
                } else {
                  rows.current.set(level.id, element);
                }
              }}
            >
              {canReorder ? (
                <ItemMedia className="cursor-grab text-muted-foreground">
                  <GripVerticalIcon aria-hidden="true" className="size-4" />
                </ItemMedia>
              ) : null}
              <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                {index + 1}
              </ItemMedia>
              {editing?.id === level.id ? (
                <form
                  className="min-w-0 flex-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (editing.name.trim() !== '') {
                      rename.mutate({ id: level.id, name: editing.name.trim() });
                    }
                  }}
                >
                  <InputGroup>
                    <InputGroupInput
                      autoFocus
                      onFocus={(event) => event.currentTarget.select()}
                      aria-label={`Name of level ${level.name}`}
                      autoComplete="off"
                      value={editing.name}
                      onChange={(event) => setEditing({ id: level.id, name: event.target.value })}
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
                            aria-label="Save level"
                            disabled={rename.isPending || editing.name.trim() === ''}
                          >
                            {rename.isPending ? (
                              <Spinner aria-hidden="true" />
                            ) : (
                              <CheckIcon aria-hidden="true" />
                            )}
                          </InputGroupButton>
                        </TooltipTrigger>
                        <TooltipContent>Save level</TooltipContent>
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
              ) : (
                <ItemContent className="min-w-0">
                  <ItemTitle className="w-full min-w-0">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="min-w-0 truncate">{level.name}</span>
                      </TooltipTrigger>
                      <TooltipContent>{level.name}</TooltipContent>
                    </Tooltip>
                    {level.id === leafId ? <Badge variant="secondary">Leaf</Badge> : null}
                  </ItemTitle>
                  {memberCount(index) === undefined ? null : (
                    <ItemDescription className="truncate">{memberCount(index)}</ItemDescription>
                  )}
                </ItemContent>
              )}
              {readOnly ? null : (
                <ItemActions>
                  <RowActions
                    name={level.name}
                    actions={[
                      {
                        label: 'Move up',
                        disabled: index === 0 || reorder.isPending,
                        onSelect: () => moveLevel(level.id, index - 1),
                      },
                      {
                        label: 'Move down',
                        disabled: index === dimension.levels.length - 1 || reorder.isPending,
                        onSelect: () => moveLevel(level.id, index + 1),
                      },
                      {
                        label: 'Rename',
                        onSelect: () => {
                          rename.reset();
                          setEditing({ id: level.id, name: level.name });
                        },
                      },
                      {
                        label: 'Delete',
                        destructive: true,
                        onSelect: (trigger) => {
                          remove.reset();
                          setDeleting({ level, trigger });
                        },
                      },
                    ]}
                  />
                </ItemActions>
              )}
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
      {readOnly ? null : (
        <CardFooter>
          <form onSubmit={submitAdd} className="w-full max-w-sm">
            <Field data-disabled={atMaximum}>
              <FieldLabel htmlFor={`${id}-new-level`} className="sr-only">
                New leaf level
              </FieldLabel>
              <InputGroup>
                <InputGroupInput
                  id={`${id}-new-level`}
                  placeholder="New leaf level"
                  autoComplete="off"
                  value={newName}
                  disabled={atMaximum}
                  onChange={(event) => setNewName(event.target.value)}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    type="submit"
                    size="sm"
                    disabled={atMaximum || add.isPending || newName.trim() === ''}
                  >
                    {add.isPending ? (
                      <Spinner aria-hidden="true" />
                    ) : (
                      <PlusIcon aria-hidden="true" />
                    )}
                    Add level
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
              {atMaximum ? (
                <FieldDescription>
                  A dimension can have at most {MAX_DIMENSION_LEVELS} levels.
                </FieldDescription>
              ) : null}
            </Field>
          </form>
        </CardFooter>
      )}
      {deleting === undefined ? null : (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setDeleting(undefined);
            }
          }}
          title={`Delete level ${deleting.level.name}?`}
          description={levelDeleteConsequence(
            counts?.[dimension.levels.findIndex((level) => level.id === deleting.level.id) + 1],
          )}
          confirmLabel="Delete level"
          returnFocus={deleting.trigger}
          pending={remove.isPending}
          blocked={blockingData(remove.error).length > 0}
          alert={<MutationError error={remove.error} />}
          onConfirm={() => remove.mutate(deleting.level.id)}
        />
      )}
    </Card>
  );
}

/** "1,240 members at this level and their values will be deleted. This cannot be undone." */
export function levelDeleteConsequence(members: number | undefined): string {
  const who =
    members === undefined
      ? 'The members at this level'
      : `${plural(members, 'member')} at this level`;
  return `${who} and their values will be deleted. This cannot be undone.`;
}
