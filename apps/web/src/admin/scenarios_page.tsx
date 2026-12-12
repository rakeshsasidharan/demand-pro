import { CopyScenarioSchema, CreateScenarioSchema, type ReadScenario } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';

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
      <table>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Code</th>
            <th scope="col">Status</th>
            <th scope="col">Actions</th>
          </tr>
        </thead>
        <tbody>
          {scenarios.map((scenario) => (
            <tr key={scenario.id}>
              <th scope="row">
                {scenario.name}
                {scenario.isDefault ? ' (default)' : ''}
              </th>
              <td>{scenario.code}</td>
              <td>{scenario.status === 'archived' ? 'Archived' : 'Active'}</td>
              <td className="admin-row">
                <button
                  type="button"
                  onClick={() => {
                    update.reset();
                    setCopying(scenario);
                  }}
                >
                  Copy {scenario.name}
                </button>
                {scenario.status === 'active' ? (
                  <button
                    type="button"
                    disabled={update.isPending || scenario.isDefault}
                    title={
                      scenario.isDefault ? 'The default scenario cannot be archived' : undefined
                    }
                    onClick={() => update.mutate({ id: scenario.id, body: { status: 'archived' } })}
                  >
                    Archive {scenario.name}
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={update.isPending}
                    onClick={() => update.mutate({ id: scenario.id, body: { status: 'active' } })}
                  >
                    Restore {scenario.name}
                  </button>
                )}
                {scenario.isDefault || scenario.status === 'archived' ? null : (
                  <button
                    type="button"
                    disabled={update.isPending}
                    onClick={() => update.mutate({ id: scenario.id, body: { isDefault: true } })}
                  >
                    Make {scenario.name} the default
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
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
    <form onSubmit={submit} className="admin-form" aria-label={heading}>
      <h3>{heading}</h3>
      {source === undefined ? null : (
        <p>
          The copy starts with exactly the values of {source.name}. Later edits do not affect either
          one.
        </p>
      )}
      <label>
        Scenario code
        <input value={code} onChange={(event) => setCode(event.target.value)} />
      </label>
      <label>
        Scenario name
        <input value={name} onChange={(event) => setName(event.target.value)} />
      </label>
      {problems.length > 0 ? (
        <ul role="alert" aria-label="Form problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}
      <MutationError error={save.error} />
      <div className="admin-row">
        <button type="submit" disabled={save.isPending}>
          {source === undefined ? 'Create scenario' : 'Create copy'}
        </button>
        {source === undefined ? null : (
          <button type="button" onClick={onCancel}>
            Cancel copy
          </button>
        )}
      </div>
    </form>
  );
}
