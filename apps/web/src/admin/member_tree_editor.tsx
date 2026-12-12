import type { CompactMembers, Dimension } from '@demandpro/domain';
import { useMemo, useState, type FormEvent } from 'react';
import { useEndpoints } from '../api/api_context';
import { AttributeGrid } from './attribute_grid';
import { MutationError } from './blocking_errors';
import {
  buildMemberTree,
  flattenTree,
  isDescendant,
  parentIds,
  pathOf,
  validNewParents,
  visibleWindow,
  type MemberTree,
  type TreeMember,
} from './member_tree';
import { useAdminMutation } from './use_admin_mutation';

export const ROW_HEIGHT = 32;
/** The scroll container is this tall at most; the window of rows to render is computed from it. */
const VIEWPORT_HEIGHT = 480;

interface PendingMove {
  member: TreeMember;
  newParent: TreeMember;
}

/**
 * The member tree of one dimension: a virtualized, keyboard-reachable tree with inline rename,
 * add, delete, drag-to-reparent (with confirmation) and an attribute grid for the selection.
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
  const [selectedId, setSelectedId] = useState<string | undefined>();
  const [renaming, setRenaming] = useState<{ id: string; name: string } | undefined>();
  const [pending, setPending] = useState<PendingMove | undefined>();
  const [moveChoice, setMoveChoice] = useState<{ id: string; parentId: string } | undefined>();
  const [deleting, setDeleting] = useState<TreeMember | undefined>();
  const [cascade, setCascade] = useState(false);
  const [adding, setAdding] = useState<
    { parentId: string; code: string; name: string } | undefined
  >();
  const [dragId, setDragId] = useState<string | undefined>();
  const [scrollTop, setScrollTop] = useState(0);

  const options = { dimensionId: dimension.id };
  const rename = useAdminMutation(
    (input: { id: string; name: string }) =>
      endpoints.admin.updateMember(dimension.id, input.id, { name: input.name }),
    { ...options, onSuccess: () => setRenaming(undefined) },
  );
  const reparent = useAdminMutation(
    (move: PendingMove) =>
      endpoints.admin.updateMember(dimension.id, move.member.id, { parentId: move.newParent.id }),
    {
      ...options,
      onSuccess: () => {
        setPending(undefined);
        setMoveChoice(undefined);
      },
    },
  );
  const create = useAdminMutation(
    (input: { parentId: string; code: string; name: string }) =>
      endpoints.admin.createMember(dimension.id, input),
    {
      ...options,
      onSuccess: () => {
        if (adding !== undefined) {
          setExpanded((current) => new Set(current).add(adding.parentId));
        }
        setAdding(undefined);
      },
    },
  );
  const remove = useAdminMutation(
    (input: { id: string; cascade: boolean }) =>
      endpoints.admin.deleteMember(dimension.id, input.id, input.cascade),
    {
      ...options,
      onSuccess: () => {
        setDeleting(undefined);
        setSelectedId(undefined);
      },
    },
  );
  const error = rename.error ?? reparent.error ?? create.error ?? remove.error;

  const rows = useMemo(() => flattenTree(tree, expanded), [tree, expanded]);
  const { start, end } = visibleWindow(scrollTop, VIEWPORT_HEIGHT, ROW_HEIGHT, rows.length);
  const selected = selectedId === undefined ? undefined : tree.byId.get(selectedId);
  const leafLevelIndex = dimension.levels.length;
  const levelName = (levelIndex: number): string =>
    dimension.levels[levelIndex - 1]?.name ?? 'Member';

  function toggle(id: string): void {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }

  function proposeMove(member: TreeMember, newParentId: string): void {
    const newParent = tree.byId.get(newParentId);
    if (newParent === undefined || newParent.id === member.parentId) {
      return;
    }
    if (!validNewParents(tree, member.id).some((parent) => parent.id === newParent.id)) {
      return;
    }
    reparent.reset();
    setPending({ member, newParent });
  }

  function submitAdd(event: FormEvent): void {
    event.preventDefault();
    if (adding !== undefined) {
      create.mutate({
        parentId: adding.parentId,
        code: adding.code.trim(),
        name: adding.name.trim(),
      });
    }
  }

  return (
    <section aria-labelledby="members-heading">
      <h3 id="members-heading">Members</h3>
      <div className="admin-row">
        <button
          type="button"
          onClick={() => setExpanded(parentIds(tree))}
          disabled={tree.byId.size <= 1}
        >
          Expand all
        </button>
        <button type="button" onClick={() => setExpanded(new Set())}>
          Collapse all
        </button>
        {tree.rootId !== undefined && leafLevelIndex >= 1 ? (
          <button
            type="button"
            onClick={() => {
              create.reset();
              setAdding({ parentId: tree.rootId ?? '', code: '', name: '' });
            }}
          >
            Add {levelName(1)}
          </button>
        ) : null}
      </div>
      {adding === undefined ? null : (
        <form onSubmit={submitAdd} className="admin-form" aria-label="New member">
          <p>
            New {levelName((tree.byId.get(adding.parentId)?.levelIndex ?? 0) + 1)} under{' '}
            {pathOf(tree, adding.parentId)}
          </p>
          <label>
            Member code
            <input
              value={adding.code}
              onChange={(event) => setAdding({ ...adding, code: event.target.value })}
            />
          </label>
          <label>
            Member name
            <input
              value={adding.name}
              onChange={(event) => setAdding({ ...adding, name: event.target.value })}
            />
          </label>
          <button type="submit" disabled={create.isPending}>
            Create member
          </button>
          <button type="button" onClick={() => setAdding(undefined)}>
            Cancel
          </button>
        </form>
      )}
      {rows.length === 0 ? (
        <p>This dimension has no members yet. Add one, or import a CSV file.</p>
      ) : (
        <div
          className="member-tree-viewport"
          onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
          style={{ maxHeight: VIEWPORT_HEIGHT, overflowY: 'auto' }}
        >
          <div
            role="tree"
            aria-label={`${dimension.name} members`}
            style={{ height: rows.length * ROW_HEIGHT, position: 'relative' }}
          >
            {rows.slice(start, end).map((row, offset) => {
              const { member } = row;
              const index = start + offset;
              const isSelected = member.id === selectedId;
              const renamingThis = renaming?.id === member.id;
              const canAddChild = member.levelIndex < leafLevelIndex;
              return (
                <div
                  key={member.id}
                  role="treeitem"
                  aria-level={row.depth + 1}
                  aria-selected={isSelected}
                  {...(row.hasChildren ? { 'aria-expanded': row.expanded } : {})}
                  className={`member-row${isSelected ? ' selected' : ''}`}
                  style={{
                    position: 'absolute',
                    top: index * ROW_HEIGHT,
                    height: ROW_HEIGHT,
                    paddingLeft: row.depth * 20,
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
                      validNewParents(tree, dragged.id).some((parent) => parent.id === member.id)
                    ) {
                      event.preventDefault();
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    const dragged = dragId === undefined ? undefined : tree.byId.get(dragId);
                    setDragId(undefined);
                    if (dragged !== undefined && !isDescendant(tree, member.id, dragged.id)) {
                      proposeMove(dragged, member.id);
                    }
                  }}
                >
                  {row.hasChildren ? (
                    <button
                      type="button"
                      aria-label={`${row.expanded ? 'Collapse' : 'Expand'} ${member.name}`}
                      onClick={() => toggle(member.id)}
                    >
                      {row.expanded ? '▾' : '▸'}
                    </button>
                  ) : (
                    <span className="chevron-space" aria-hidden="true" />
                  )}
                  {renamingThis ? (
                    <form
                      className="admin-row"
                      onSubmit={(event) => {
                        event.preventDefault();
                        rename.mutate({ id: member.id, name: renaming.name.trim() });
                      }}
                    >
                      <input
                        aria-label={`New name for ${member.name}`}
                        autoFocus
                        value={renaming.name}
                        onChange={(event) =>
                          setRenaming({ id: member.id, name: event.target.value })
                        }
                        onKeyDown={(event) => {
                          if (event.key === 'Escape') {
                            setRenaming(undefined);
                          }
                        }}
                      />
                      <button type="submit">Save name</button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="member-name"
                      aria-label={`Select ${member.name}`}
                      onClick={() => setSelectedId(member.id)}
                      onDoubleClick={() => {
                        rename.reset();
                        setRenaming({ id: member.id, name: member.name });
                      }}
                    >
                      {member.name}
                    </button>
                  )}
                  <span className="member-code">{member.code}</span>
                  <span className="level-badge">{levelName(member.levelIndex)}</span>
                  {isSelected && !renamingThis ? (
                    <span className="member-actions">
                      <button
                        type="button"
                        onClick={() => {
                          rename.reset();
                          setRenaming({ id: member.id, name: member.name });
                        }}
                      >
                        Rename {member.name}
                      </button>
                      {canAddChild ? (
                        <button
                          type="button"
                          onClick={() => {
                            create.reset();
                            setAdding({ parentId: member.id, code: '', name: '' });
                          }}
                        >
                          Add {levelName(member.levelIndex + 1)} under {member.name}
                        </button>
                      ) : null}
                      {validNewParents(tree, member.id).length > 0 ? (
                        <button
                          type="button"
                          onClick={() =>
                            setMoveChoice({
                              id: member.id,
                              parentId: validNewParents(tree, member.id)[0]?.id ?? '',
                            })
                          }
                        >
                          Move {member.name}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => {
                          remove.reset();
                          setCascade(false);
                          setDeleting(member);
                        }}
                      >
                        Delete {member.name}
                      </button>
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <p className="hint">Drag a member onto another {parentHint(tree, selected)} to move it.</p>

      {moveChoice === undefined ? null : (
        <MoveChooser
          tree={tree}
          memberId={moveChoice.id}
          parentId={moveChoice.parentId}
          onChange={(parentId) => setMoveChoice({ id: moveChoice.id, parentId })}
          onCancel={() => setMoveChoice(undefined)}
          onChoose={(member, parentId) => {
            setMoveChoice(undefined);
            proposeMove(member, parentId);
          }}
        />
      )}

      {pending === undefined ? null : (
        <div role="alertdialog" aria-labelledby="move-heading" className="admin-dialog">
          <h4 id="move-heading">Move {pending.member.name}?</h4>
          <p>
            Move {pathOf(tree, pending.member.id)} under {pathOf(tree, pending.newParent.id)}.
            Totals of both parents are recalculated.
          </p>
          <button
            type="button"
            disabled={reparent.isPending}
            onClick={() => reparent.mutate(pending)}
          >
            Confirm move
          </button>
          <button type="button" onClick={() => setPending(undefined)}>
            Cancel move
          </button>
        </div>
      )}

      {deleting === undefined ? null : (
        <div role="alertdialog" aria-labelledby="delete-heading" className="admin-dialog">
          <h4 id="delete-heading">Delete {deleting.name}?</h4>
          {deleting.childIds.length > 0 ? (
            <label>
              <input
                type="checkbox"
                checked={cascade}
                onChange={(event) => setCascade(event.target.checked)}
              />
              Also delete its {countDescendants(tree, deleting.id)} descendants
            </label>
          ) : null}
          <button
            type="button"
            disabled={remove.isPending}
            onClick={() => remove.mutate({ id: deleting.id, cascade })}
          >
            Confirm delete
          </button>
          <button type="button" onClick={() => setDeleting(undefined)}>
            Cancel delete
          </button>
        </div>
      )}

      <MutationError error={error} />
      {selected === undefined ? null : (
        <AttributeGrid key={selected.id} dimensionId={dimension.id} member={selected} />
      )}
    </section>
  );
}

function parentHint(tree: MemberTree, selected: TreeMember | undefined): string {
  const parent = selected?.parentId === undefined ? undefined : tree.byId.get(selected.parentId);
  return parent === undefined
    ? 'at the same level as its parent'
    : `at the level of ${parent.name}`;
}

function countDescendants(tree: MemberTree, id: string): number {
  const member = tree.byId.get(id);
  return (member?.childIds ?? []).reduce(
    (total, childId) => total + 1 + countDescendants(tree, childId),
    0,
  );
}

/** The keyboard route to re-parenting: pick the new parent from a list. */
function MoveChooser(props: {
  tree: MemberTree;
  memberId: string;
  parentId: string;
  onChange: (parentId: string) => void;
  onChoose: (member: TreeMember, parentId: string) => void;
  onCancel: () => void;
}) {
  const member = props.tree.byId.get(props.memberId);
  if (member === undefined) {
    return null;
  }
  return (
    <form
      className="admin-form"
      aria-label={`Move ${member.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        props.onChoose(member, props.parentId);
      }}
    >
      <label>
        New parent
        <select value={props.parentId} onChange={(event) => props.onChange(event.target.value)}>
          {validNewParents(props.tree, member.id).map((parent) => (
            <option key={parent.id} value={parent.id}>
              {pathOf(props.tree, parent.id)}
            </option>
          ))}
        </select>
      </label>
      <button type="submit">Choose parent</button>
      <button type="button" onClick={props.onCancel}>
        Cancel
      </button>
    </form>
  );
}
