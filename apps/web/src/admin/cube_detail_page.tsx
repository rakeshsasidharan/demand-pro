import {
  MAX_GENERATED_INTERSECTIONS,
  type MembersResponse,
  type ReadCube,
} from '@demandpro/domain';
import { useQueries, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { previewGeneration } from './generation';
import { ImportPanel } from './import_panel';
import { buildMemberTree, type MemberTree } from './member_tree';
import { MemberPicker } from './member_picker';
import { MODEL_KEY, membersKey, useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export const intersectionsKey = (cubeId: string) => ['intersections', cubeId] as const;

const format = (value: number): string => value.toLocaleString('en-US');

/** `/admin/cubes/:cubeId`: details, intersection count, CSV import and generation. */
export function CubeDetailPage() {
  const { cubeId = '' } = useParams();
  const endpoints = useEndpoints();
  const model = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  const cube = model.data?.cubes.find((candidate) => candidate.id === cubeId);
  const count = useQuery({
    queryKey: intersectionsKey(cubeId),
    queryFn: ({ signal }) => endpoints.intersections(cubeId, signal),
    enabled: cube !== undefined,
  });

  if (model.isPending) {
    return <PageSkeleton label="Loading cube" />;
  }
  if (model.isError) {
    return (
      <ErrorPage
        title="The cube could not be loaded"
        error={model.error}
        onRetry={() => void model.refetch()}
        retrying={model.isFetching}
      />
    );
  }
  if (cube === undefined) {
    return (
      <section>
        <h2>Cube not found</h2>
        <Link to="/admin/cubes">Back to cubes</Link>
      </section>
    );
  }
  const names = new Map(model.data.dimensions.map((dimension) => [dimension.id, dimension.name]));
  return (
    <section aria-labelledby="cube-heading">
      <p>
        <Link to="/admin/cubes">Cubes</Link>
      </p>
      <h2 id="cube-heading">{cube.name}</h2>
      <p>Dimensions: {cube.dimensionIds.map((id) => names.get(id) ?? id).join(' × ')} × Time</p>
      {count.isPending ? <p role="status">Counting intersections…</p> : null}
      {count.isError ? (
        <ErrorPage
          title="The intersections could not be counted"
          error={count.error}
          onRetry={() => void count.refetch()}
          retrying={count.isFetching}
        />
      ) : null}
      {count.data === undefined ? null : (
        <p>
          <strong>{format(count.data.intersections.count)}</strong>{' '}
          {count.data.intersections.count === 1 ? 'intersection' : 'intersections'}
        </p>
      )}
      <CubeDetails cube={cube} />
      <ImportPanel
        type="intersections"
        cubeCode={cube.code}
        heading="Import intersections from CSV"
        columns={
          cube.dimensionIds.map((id) => names.get(id) ?? id).join(', ') +
          ' (one column per cube dimension, holding member codes)'
        }
        fileLabel="Intersections CSV file"
        refreshKeys={[intersectionsKey(cube.id)]}
      />
      <GeneratePanel cube={cube} dimensionNames={names} />
    </section>
  );
}

function CubeDetails({ cube }: { cube: ReadCube }) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [name, setName] = useState(cube.name);
  const [code, setCode] = useState(cube.code);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const update = useAdminMutation((body: { name: string; code: string }) =>
    endpoints.admin.updateCube(cube.id, body),
  );
  const remove = useAdminMutation(() => endpoints.admin.deleteCube(cube.id), {
    onSuccess: () => void navigate('/admin/cubes'),
  });
  return (
    <section aria-labelledby="cube-details-heading">
      <h3 id="cube-details-heading">Details</h3>
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({ name: name.trim(), code: code.trim() });
        }}
      >
        <label>
          Cube name
          <Input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <label>
          Cube code
          <Input value={code} onChange={(event) => setCode(event.target.value)} />
        </label>
        <Button type="submit" disabled={update.isPending}>
          Save details
        </Button>
      </form>
      <MutationError error={update.error} />
      <Button variant="destructive" type="button" onClick={() => setConfirmDelete(true)}>
        Delete cube
      </Button>
      {confirmDelete ? (
        <div
          role="alertdialog"
          aria-labelledby="delete-cube-heading"
          className="max-w-lg rounded-lg border-2 bg-card p-4 my-4 shadow-sm [&_button]:mr-2"
        >
          <h4 id="delete-cube-heading">Delete {cube.name}?</h4>
          <p>The cube is removed unless measures or values still use it.</p>
          <Button
            type="button"
            disabled={remove.isPending}
            onClick={() => remove.mutate(undefined)}
          >
            Confirm delete cube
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

/** Generate all combinations of the selected members, with a count preview and a confirmation. */
function GeneratePanel({
  cube,
  dimensionNames,
}: {
  cube: ReadCube;
  dimensionNames: ReadonlyMap<string, string>;
}) {
  const endpoints = useEndpoints();
  const memberQueries = useQueries({
    queries: cube.dimensionIds.map((dimensionId) => ({
      queryKey: membersKey(dimensionId),
      queryFn: ({ signal }: { signal: AbortSignal }) => endpoints.members(dimensionId, signal),
      select: selectTree,
    })),
  });
  const [selections, setSelections] = useState<string[][]>(() => cube.dimensionIds.map(() => []));
  const [confirming, setConfirming] = useState(false);
  const generate = useAdminMutation(
    (body: string[][]) => endpoints.admin.generateIntersections(cube.id, { selections: body }),
    { onSuccess: () => setConfirming(false) },
  );
  const trees = memberQueries.flatMap((query) => (query.data === undefined ? [] : [query.data]));
  const loaded = trees.length === memberQueries.length;
  const preview = previewGeneration(trees, selections);
  const empty = selections.some((selection) => selection.length === 0);
  const failed = memberQueries.find((query) => query.isError);

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (!empty && !preview.tooMany && preview.combinations > 0) {
      generate.reset();
      setConfirming(true);
    }
  }

  const result = generate.data as
    { data: { combinations: number; created: number; alreadyExisting: number } } | undefined;
  return (
    <section aria-labelledby="generate-heading">
      <h3 id="generate-heading">Generate all combinations</h3>
      <p>
        Choose members in every dimension. A member above the leaf level stands for all of its
        leaves, and every combination becomes an intersection. Existing intersections are kept.
      </p>
      {failed === undefined ? null : (
        <ErrorPage
          title="Members could not be loaded"
          error={failed.error}
          onRetry={() => memberQueries.forEach((query) => void query.refetch())}
        />
      )}
      {!loaded && failed === undefined ? <PageSkeleton label="Loading members" /> : null}
      {loaded ? (
        <form onSubmit={submit}>
          {cube.dimensionIds.map((dimensionId, index) => (
            <MemberPicker
              key={dimensionId}
              label={dimensionNames.get(dimensionId) ?? dimensionId}
              tree={trees[index] ?? EMPTY_TREE}
              selected={selections[index] ?? []}
              onChange={(next) => setSelections(selections.map((s, i) => (i === index ? next : s)))}
            />
          ))}
          <p role="status" aria-label="Combination count">
            {empty
              ? 'Select at least one member in every dimension.'
              : `${format(preview.combinations)} combinations (${preview.perDimension.map(format).join(' × ')} leaves).`}
          </p>
          {preview.tooMany ? (
            <p role="alert">
              This selection describes more than {format(MAX_GENERATED_INTERSECTIONS)} combinations,
              the most one generation can create. Select fewer members, or generate in several
              steps.
            </p>
          ) : null}
          <Button
            type="submit"
            disabled={empty || preview.tooMany || preview.combinations === 0 || generate.isPending}
          >
            Review and generate
          </Button>
        </form>
      ) : null}
      {confirming ? (
        <div
          role="alertdialog"
          aria-labelledby="generate-confirm-heading"
          className="max-w-lg rounded-lg border-2 bg-card p-4 my-4 shadow-sm [&_button]:mr-2"
        >
          <h4 id="generate-confirm-heading">
            Create {format(preview.combinations)} intersections?
          </h4>
          <p>Combinations that already exist are kept and not duplicated.</p>
          <Button
            type="button"
            disabled={generate.isPending}
            onClick={() => generate.mutate(selections)}
          >
            Confirm generate
          </Button>
          <Button variant="outline" type="button" onClick={() => setConfirming(false)}>
            Cancel generate
          </Button>
        </div>
      ) : null}
      <MutationError error={generate.error} />
      {result === undefined ? null : (
        <p role="status">
          Created {format(result.data.created)} intersections; {format(result.data.alreadyExisting)}{' '}
          already existed.
        </p>
      )}
    </section>
  );
}

/** Built once per members response by React Query, so the tree is not rebuilt on each render. */
function selectTree(response: MembersResponse): MemberTree {
  return buildMemberTree(response.members);
}

const EMPTY_TREE: MemberTree = { byId: new Map(), rootId: undefined };
