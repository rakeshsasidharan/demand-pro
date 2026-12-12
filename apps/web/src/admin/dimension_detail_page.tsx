import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { ImportPanel } from './import_panel';
import { LevelEditor } from './level_editor';
import { MemberTreeEditor } from './member_tree_editor';
import { MODEL_KEY, membersKey, useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** `/admin/dimensions/:dimensionId`: rename, levels, member tree and CSV import. */
export function DimensionDetailPage() {
  const { dimensionId = '' } = useParams();
  const endpoints = useEndpoints();
  const model = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  const dimension = model.data?.dimensions.find((candidate) => candidate.id === dimensionId);
  const isTime = dimension?.kind === 'time';
  const members = useQuery({
    queryKey: membersKey(dimensionId),
    queryFn: ({ signal }) => endpoints.members(dimensionId, signal),
    enabled: dimension !== undefined && !isTime,
  });

  if (model.isPending) {
    return <PageSkeleton label="Loading dimension" />;
  }
  if (model.isError) {
    return (
      <ErrorPage
        title="The dimension could not be loaded"
        error={model.error}
        onRetry={() => void model.refetch()}
        retrying={model.isFetching}
      />
    );
  }
  if (dimension === undefined) {
    return (
      <section>
        <h2>Dimension not found</h2>
        <Link to="/admin/dimensions">Back to dimensions</Link>
      </section>
    );
  }
  return (
    <section aria-labelledby="dimension-heading">
      <p>
        <Link to="/admin/dimensions">Dimensions</Link>
      </p>
      <h2 id="dimension-heading">{dimension.name}</h2>
      {isTime ? (
        <p role="note">
          The time dimension is generated from the time configuration. Its members cannot be edited
          here. Change the calendar in <Link to="/admin/time">Admin › Time</Link>.
        </p>
      ) : (
        <>
          <DimensionDetails dimension={dimension} />
          <LevelEditor dimension={dimension} />
          {members.isPending ? <PageSkeleton label="Loading members" /> : null}
          {members.isError ? (
            <ErrorPage
              title="Members could not be loaded"
              error={members.error}
              onRetry={() => void members.refetch()}
              retrying={members.isFetching}
            />
          ) : null}
          {members.data === undefined ? null : (
            <MemberTreeEditor dimension={dimension} members={members.data.members} />
          )}
          <ImportPanel
            type="members"
            heading="Import members from CSV"
            columns="dimension_code, code, name, parent_code, depth, sort_order, attributes"
            fileLabel="Members CSV file"
            refreshKeys={[membersKey(dimension.id)]}
          />
        </>
      )}
    </section>
  );
}

function DimensionDetails({
  dimension,
}: {
  dimension: { id: string; code: string; name: string };
}) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [name, setName] = useState(dimension.name);
  const [code, setCode] = useState(dimension.code);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const update = useAdminMutation(
    (body: { name: string; code: string }) => endpoints.admin.updateDimension(dimension.id, body),
    { dimensionId: dimension.id },
  );
  const remove = useAdminMutation(() => endpoints.admin.deleteDimension(dimension.id), {
    onSuccess: () => void navigate('/admin/dimensions'),
  });

  function submit(event: FormEvent): void {
    event.preventDefault();
    update.mutate({ name: name.trim(), code: code.trim() });
  }

  return (
    <section aria-labelledby="details-heading">
      <h3 id="details-heading">Details</h3>
      <form onSubmit={submit} className="form-stack">
        <label>
          Dimension name
          <Input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          Dimension code
          <Input value={code} onChange={(event) => setCode(event.target.value)} />
        </label>
        <Button type="submit" disabled={update.isPending}>
          Save details
        </Button>
      </form>
      <MutationError error={update.error} />
      <Button variant="destructive" type="button" onClick={() => setConfirmDelete(true)}>
        Delete dimension
      </Button>
      {confirmDelete ? (
        <div
          role="alertdialog"
          aria-labelledby="delete-dim-heading"
          className="max-w-lg rounded-lg border-2 bg-card p-4 my-4 shadow-sm [&_button]:mr-2"
        >
          <h4 id="delete-dim-heading">Delete {dimension.name}?</h4>
          <p>The dimension and its members are removed unless cubes or values still use them.</p>
          <Button
            type="button"
            disabled={remove.isPending}
            onClick={() => remove.mutate(undefined)}
          >
            Confirm delete dimension
          </Button>
          <Button variant="outline" type="button" onClick={() => setConfirmDelete(false)}>
            Cancel
          </Button>
          <MutationError error={remove.error} />
        </div>
      ) : null}
    </section>
  );
}
