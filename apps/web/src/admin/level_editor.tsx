import { MAX_DIMENSION_LEVELS, type Dimension, type DimensionLevel } from '@demandpro/domain';
import { CheckIcon, InfoIcon, PlusIcon, XIcon } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { RowActions } from '../components/row_actions';
import { blockingData, MutationError } from './blocking_errors';
import { plural } from './dimension_dialogs';
import { useAdminMutation } from './use_admin_mutation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
 * deleted through `ConfirmDialog`; a new leaf level is added from the footer.
 */
export function LevelEditor({ dimension, counts, readOnly = false }: LevelEditorProps) {
  const endpoints = useEndpoints();
  const id = useId();
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | undefined>();
  const [deleting, setDeleting] = useState<
    { level: DimensionLevel; trigger: HTMLButtonElement | null } | undefined
  >();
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
  const atMaximum = dimension.levels.length >= MAX_DIMENSION_LEVELS;
  const leafId = dimension.levels.at(-1)?.id;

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
        <MutationError error={add.error ?? rename.error} />
        {readOnly ? null : (
          <Alert role="note">
            <InfoIcon aria-hidden="true" />
            <AlertTitle>Reordering levels is coming soon</AlertTitle>
            <AlertDescription>
              Until then, add a level at the leaf and rename levels to change their meaning.
            </AlertDescription>
          </Alert>
        )}
        <ItemGroup aria-label="Levels, top to leaf" className="gap-2">
          {dimension.levels.map((level, index) => (
            <Item
              key={level.id}
              role="listitem"
              variant="outline"
              size="sm"
              className="h-18 flex-nowrap"
              ref={(element) => {
                if (element === null) {
                  rows.current.delete(level.id);
                } else {
                  rows.current.set(level.id, element);
                }
              }}
            >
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
