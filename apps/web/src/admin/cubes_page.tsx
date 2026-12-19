import { CreateCubeSchema, type CreateCube } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

/** `/admin/cubes`: the cube list and the form to create one by picking dimensions. */
export function CubesPage() {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading cubes" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="Cubes could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  const names = new Map(query.data.dimensions.map((dimension) => [dimension.id, dimension.name]));
  const standard = query.data.dimensions.filter((dimension) => dimension.kind === 'standard');
  return (
    <section aria-labelledby="cubes-heading">
      <p>
        <Link to="/admin">Model administration</Link>
      </p>
      <h2 id="cubes-heading">Cubes</h2>
      {query.data.cubes.length === 0 ? (
        <p>No cubes yet. Create one below by choosing its dimensions.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">Code</TableHead>
              <TableHead scope="col">Dimensions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {query.data.cubes.map((cube) => (
              <TableRow key={cube.id}>
                <TableHead scope="row">
                  <Link to={`/admin/cubes/${encodeURIComponent(cube.id)}`}>{cube.name}</Link>
                </TableHead>
                <TableCell>{cube.code}</TableCell>
                <TableCell>
                  {cube.dimensionIds.map((id) => names.get(id) ?? id).join(' × ')} × Time
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <CreateCubeForm dimensions={standard.map(({ id, name }) => ({ id, name }))} />
    </section>
  );
}

function CreateCubeForm({ dimensions }: { dimensions: Array<{ id: string; name: string }> }) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [problems, setProblems] = useState<string[]>([]);
  const create = useAdminMutation((body: CreateCube) => endpoints.admin.createCube(body));
  const nameOf = (id: string): string => dimensions.find((d) => d.id === id)?.name ?? id;

  function move(index: number, by: -1 | 1): void {
    const next = [...chosen];
    const other = index + by;
    if (other < 0 || other >= next.length) {
      return;
    }
    [next[index], next[other]] = [next[other] as string, next[index] as string];
    setChosen(next);
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    const parsed = CreateCubeSchema.safeParse({ code, name, dimensionIds: chosen });
    if (!parsed.success) {
      setProblems(parsed.error.issues.map((issue) => issue.message));
      return;
    }
    setProblems([]);
    create.mutate(parsed.data, {
      onSuccess: (result) => {
        const id = (result as { data?: { id?: unknown } }).data?.id;
        setCode('');
        setName('');
        setChosen([]);
        if (typeof id === 'string' || typeof id === 'number') {
          void navigate(`/admin/cubes/${encodeURIComponent(String(id))}`);
        }
      },
    });
  }

  return (
    <form onSubmit={submit} className="form-stack" aria-labelledby="new-cube-heading">
      <h3 id="new-cube-heading">New cube</h3>
      <label>
        Cube code
        <Input value={code} onChange={(event) => setCode(event.target.value)} />
      </label>
      <label>
        Cube name
        <Input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <FieldSet>
        <FieldLegend>Dimensions (time is always included)</FieldLegend>
        {dimensions.length === 0 ? <p>Create a dimension first.</p> : null}
        {dimensions.map((dimension) => (
          <label key={dimension.id}>
            <input
              type="checkbox"
              checked={chosen.includes(dimension.id)}
              onChange={(event) =>
                setChosen(
                  event.target.checked
                    ? [...chosen, dimension.id]
                    : chosen.filter((id) => id !== dimension.id),
                )
              }
            />
            {dimension.name}
          </label>
        ))}
      </FieldSet>
      {chosen.length > 1 ? (
        <ol aria-label="Dimension order">
          {chosen.map((id, index) => (
            <li key={id} className="row-inline">
              {nameOf(id)}
              <Button
                variant="outline"
                type="button"
                disabled={index === 0}
                onClick={() => move(index, -1)}
              >
                Move {nameOf(id)} up
              </Button>
              <Button
                variant="outline"
                type="button"
                disabled={index === chosen.length - 1}
                onClick={() => move(index, 1)}
              >
                Move {nameOf(id)} down
              </Button>
            </li>
          ))}
        </ol>
      ) : null}
      {problems.length > 0 ? (
        <ul role="alert" aria-label="Form problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
      <MutationError error={create.error} />
      <Button type="submit" disabled={create.isPending}>
        {create.isPending ? 'Creating…' : 'Create cube'}
      </Button>
    </form>
  );
}
