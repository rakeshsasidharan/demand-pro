import { MAX_DIMENSION_LEVELS, type Dimension } from '@demandpro/domain';
import { useState, type FormEvent } from 'react';
import { useEndpoints } from '../api/api_context';
import { MutationError } from './blocking_errors';
import { useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** Level list with rename, add and delete. The root member "All" sits above the first level. */
export function LevelEditor({ dimension }: { dimension: Dimension }) {
  const endpoints = useEndpoints();
  const [newName, setNewName] = useState('');
  const [editing, setEditing] = useState<{ id: string; name: string } | undefined>();
  const add = useAdminMutation((name: string) => endpoints.admin.addLevel(dimension.id, { name }), {
    dimensionId: dimension.id,
    onSuccess: () => setNewName(''),
  });
  const rename = useAdminMutation(
    (input: { id: string; name: string }) =>
      endpoints.admin.renameLevel(dimension.id, input.id, input.name),
    { dimensionId: dimension.id, onSuccess: () => setEditing(undefined) },
  );
  const remove = useAdminMutation(
    (levelId: string) => endpoints.admin.deleteLevel(dimension.id, levelId),
    { dimensionId: dimension.id },
  );
  const error = add.error ?? rename.error ?? remove.error;
  const canAdd = dimension.levels.length < MAX_DIMENSION_LEVELS;

  function submitAdd(event: FormEvent): void {
    event.preventDefault();
    if (newName.trim() !== '') {
      add.mutate(newName.trim());
    }
  }

  return (
    <section aria-labelledby="levels-heading">
      <h3 id="levels-heading">Levels</h3>
      <ol aria-label="Levels, top to leaf">
        {dimension.levels.map((level) => (
          <li key={level.id}>
            {editing?.id === level.id ? (
              <form
                className="row-inline"
                onSubmit={(event) => {
                  event.preventDefault();
                  rename.mutate({ id: level.id, name: editing.name });
                }}
              >
                <Input
                  aria-label={`Name of level ${level.name}`}
                  value={editing.name}
                  onChange={(event) => setEditing({ id: level.id, name: event.target.value })}
                />
                <Button type="submit">Save level</Button>
                <Button variant="outline" type="button" onClick={() => setEditing(undefined)}>
                  Cancel
                </Button>
              </form>
            ) : (
              <span className="row-inline">
                {level.name}
                <Button
                  variant="outline"
                  type="button"
                  onClick={() => setEditing({ id: level.id, name: level.name })}
                >
                  Rename {level.name}
                </Button>
                <Button
                  variant="destructive"
                  type="button"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(level.id)}
                >
                  Delete {level.name}
                </Button>
              </span>
            )}
          </li>
        ))}
      </ol>
      <p role="note">
        Reordering levels by drag and drop is coming soon. Until then, add a level at the leaf and
        rename levels to change their meaning.
      </p>
      <form onSubmit={submitAdd} className="row-inline">
        <label>
          New leaf level
          <Input value={newName} onChange={(event) => setNewName(event.target.value)} />
        </label>
        <Button variant="outline" type="submit" disabled={!canAdd || add.isPending}>
          Add level
        </Button>
        {canAdd ? null : <span>A dimension can have at most {MAX_DIMENSION_LEVELS} levels.</span>}
      </form>
      <MutationError error={error} />
    </section>
  );
}
