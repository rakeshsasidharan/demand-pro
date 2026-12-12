import { CopyScenarioSchema, CreateScenarioSchema, type ReadScenario } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

/** `/admin/scenarios`: create, copy from another scenario, archive and restore. */
export function ScenariosPage() {
  const endpoints = useEndpoints();
  const query = useQuery({ queryKey: MODEL_KEY, queryFn: ({ signal }) => endpoints.model(signal) });
  const [copying, setCopying] = useState<ReadScenario | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const update = useAdminMutation(
    (input: { id: string; body: { status?: 'active' | 'archived'; isDefault?: true } }) =>
      endpoints.admin.updateScenario(input.id, input.body),
  );
  if (query.isPending) {
    return <PageSkeleton label="Loading scenarios" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="Scenarios could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  const scenarios = query.data.scenarios;
  return (
    <section aria-labelledby="scenarios-heading">
      <p>
        <Link to="/admin">Model administration</Link>
      </p>
      <h2 id="scenarios-heading">Scenarios</h2>
      <p>
        Every value belongs to a scenario. The selector on a worksheet appears once there is more
        than one active scenario.
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Name</TableHead>
            <TableHead scope="col">Code</TableHead>
            <TableHead scope="col">Status</TableHead>
            <TableHead scope="col">Actions</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {scenarios.map((scenario) => (
            <TableRow key={scenario.id}>
              <TableHead scope="row">
                {scenario.name}
                {scenario.isDefault ? ' (default)' : ''}
              </TableHead>
              <TableCell>{scenario.code}</TableCell>
              <TableCell>{scenario.status === 'archived' ? 'Archived' : 'Active'}</TableCell>
              <TableCell className="row-inline">
                <Button
                  type="button"
                  onClick={() => {
                    update.reset();
                    setCopying(scenario);
                  }}
                >
                  Copy {scenario.name}
                </Button>
                {scenario.status === 'active' ? (
                  <Button
                    type="button"
                    disabled={update.isPending || scenario.isDefault}
                    title={
                      scenario.isDefault ? 'The default scenario cannot be archived' : undefined
                    }
                    onClick={() => update.mutate({ id: scenario.id, body: { status: 'archived' } })}
                  >
                    Archive {scenario.name}
                  </Button>
                ) : (
                  <Button
                    type="button"
                    disabled={update.isPending}
                    onClick={() => update.mutate({ id: scenario.id, body: { status: 'active' } })}
                  >
                    Restore {scenario.name}
                  </Button>
                )}
                {scenario.isDefault || scenario.status === 'archived' ? null : (
                  <Button
                    type="button"
                    disabled={update.isPending}
                    onClick={() => update.mutate({ id: scenario.id, body: { isDefault: true } })}
                  >
                    Make {scenario.name} the default
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <MutationError error={update.error} />
      <ScenarioForm
        key={copying?.id ?? 'new'}
        {...(copying === undefined ? {} : { source: copying })}
        onCancel={() => setCopying(undefined)}
        onDone={(message) => {
          setNotice(message);
          setCopying(undefined);
        }}
      />
      {notice === undefined ? null : <p role="status">{notice}</p>}
    </section>
  );
}

function ScenarioForm({
  source,
  onDone,
  onCancel,
}: {
  source?: ReadScenario;
  onDone: (message: string) => void;
  onCancel: () => void;
}) {
  const endpoints = useEndpoints();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const save = useAdminMutation((body: { code: string; name: string }) =>
    source === undefined
      ? endpoints.admin.createScenario(body)
      : endpoints.admin.copyScenario(source.id, body),
  );
  const heading = source === undefined ? 'New scenario' : `Copy ${source.name}`;

  function submit(event: FormEvent): void {
    event.preventDefault();
    const parsed = (source === undefined ? CreateScenarioSchema : CopyScenarioSchema).safeParse({
      code,
      name,
    });
    if (!parsed.success) {
      setProblems(parsed.error.issues.map((issue) => `${issue.path.join(' ')}: ${issue.message}`));
      return;
    }
    setProblems([]);
    save.mutate(parsed.data, {
      onSuccess: () => {
        setCode('');
        setName('');
        onDone(
          `Scenario “${parsed.data.name}” ${source === undefined ? 'created' : `created with the values of ${source.name}`}.`,
        );
      },
    });
  }

  return (
    <form onSubmit={submit} className="form-stack" aria-label={heading}>
      <h3>{heading}</h3>
      {source === undefined ? null : (
        <p>
          The copy starts with exactly the values of {source.name}. Later edits do not affect either
          one.
        </p>
      )}
      <label>
        Scenario code
        <Input value={code} onChange={(event) => setCode(event.target.value)} />
      </label>
      <label>
        Scenario name
        <Input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      {problems.length > 0 ? (
        <ul role="alert" aria-label="Form problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
      <MutationError error={save.error} />
      <div className="row-inline">
        <Button type="submit" disabled={save.isPending}>
          {source === undefined ? 'Create scenario' : 'Create copy'}
        </Button>
        {source === undefined ? null : (
          <Button variant="outline" type="button" onClick={onCancel}>
            Cancel copy
          </Button>
        )}
      </div>
    </form>
  );
}
