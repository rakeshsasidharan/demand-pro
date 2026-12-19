import { CreateDimensionSchema, type CreateDimension } from '@demandpro/domain';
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

/** `/admin/dimensions`: the dimension list and the form to create one. */
export function DimensionsPage() {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading dimensions" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="Dimensions could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  return (
    <section aria-labelledby="dimensions-heading">
      <h2 id="dimensions-heading">Dimensions</h2>
      <p>
        <Link to="/admin">Model administration</Link>
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Name</TableHead>
            <TableHead scope="col">Code</TableHead>
            <TableHead scope="col">Levels</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {query.data.dimensions.map((dimension) => (
            <TableRow key={dimension.id}>
              <TableHead scope="row">
                <Link to={`/admin/dimensions/${encodeURIComponent(dimension.id)}`}>
                  {dimension.name}
                </Link>
                {dimension.kind === 'time' ? ' (time)' : ''}
              </TableHead>
              <TableCell>{dimension.code}</TableCell>
              <TableCell>{dimension.levels.map((level) => level.name).join(' › ')}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <CreateDimensionForm />
    </section>
  );
}

function CreateDimensionForm() {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [levels, setLevels] = useState(['']);
  const [problems, setProblems] = useState<string[]>([]);
  const create = useAdminMutation((body: CreateDimension) => endpoints.admin.createDimension(body));

  function submit(event: FormEvent): void {
    event.preventDefault();
    const parsed = CreateDimensionSchema.safeParse({
      code,
      name,
      levels: levels.map((level) => level.trim()).filter((level) => level !== ''),
    });
    if (!parsed.success) {
      setProblems(
        parsed.error.issues.map((issue) => `${issue.path.join(' ')}: ${issue.message}`.trim()),
      );
      return;
    }
    setProblems([]);
    create.mutate(parsed.data, {
      onSuccess: (result) => {
        const id = (result as { data?: { id?: unknown } }).data?.id;
        setCode('');
        setName('');
        setLevels(['']);
        if (typeof id === 'string' || typeof id === 'number') {
          void navigate(`/admin/dimensions/${encodeURIComponent(String(id))}`);
        }
      },
    });
  }

  return (
    <form onSubmit={submit} aria-labelledby="new-dimension-heading" className="form-stack">
      <h3 id="new-dimension-heading">New dimension</h3>
      <label>
        Code
        <Input value={code} onChange={(event) => setCode(event.target.value)} />
      </label>
      <label>
        Name
        <Input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      <FieldSet>
        <FieldLegend>Levels, top to leaf (the root “All” is added for you)</FieldLegend>
        {levels.map((level, index) => (
          <div key={index} className="row-inline">
            <label>
              <span className="sr-only">Level {index + 1} name</span>
              <Input
                aria-label={`Level ${index + 1}`}
                value={level}
                onChange={(event) =>
                  setLevels(levels.map((value, i) => (i === index ? event.target.value : value)))
                }
              />
            </label>
            <Button
              variant="destructive"
              type="button"
              disabled={levels.length === 1}
              onClick={() => setLevels(levels.filter((_, i) => i !== index))}
            >
              Remove level {index + 1}
            </Button>
          </div>
        ))}
        <Button variant="outline" type="button" onClick={() => setLevels([...levels, ''])}>
          Add level
        </Button>
      </FieldSet>
      {problems.length > 0 ? (
        <ul role="alert" aria-label="Form problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
      <MutationError error={create.error} />
      <Button type="submit" disabled={create.isPending}>
        {create.isPending ? 'Creating…' : 'Create dimension'}
      </Button>
    </form>
  );
}
