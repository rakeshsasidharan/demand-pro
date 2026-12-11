import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { formatMeasureValue } from '../format/number_format';
import { RULES } from './measure_rules';
import { MODEL_KEY } from './use_admin_mutation';

const ruleLabel = (rule: string): string =>
  RULES.find((entry) => entry.rule === rule)?.label ?? rule;

/** `/admin/measures`: every measure with its cube, rule and an example of its format. */
export function MeasuresPage() {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading measures" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="Measures could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  const cubes = new Map(query.data.cubes.map((cube) => [cube.id, cube.name]));
  const measures = [...query.data.measures].sort((a, b) => a.displayOrder - b.displayOrder);
  return (
    <section aria-labelledby="measures-heading">
      <p>
        <Link to="/admin">Model administration</Link>
      </p>
      <h2 id="measures-heading">Measures</h2>
      {query.data.cubes.length === 0 ? (
        <p role="note">
          A measure belongs to a cube. Create a cube under <Link to="/admin/cubes">Cubes</Link>{' '}
          first.
        </p>
      ) : (
        <p>
          <Link to="/admin/measures/new">New measure</Link>
        </p>
      )}
      {measures.length === 0 ? (
        <p>No measures yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Code</th>
              <th scope="col">Cube</th>
              <th scope="col">Rule</th>
              <th scope="col">Editable</th>
              <th scope="col">Example</th>
            </tr>
          </thead>
          <tbody>
            {measures.map((measure) => (
              <tr key={measure.id}>
                <th scope="row">
                  <Link to={`/admin/measures/${encodeURIComponent(measure.id)}`}>
                    {measure.name}
                  </Link>
                </th>
                <td>{measure.code}</td>
                <td>{cubes.get(measure.cubeId) ?? measure.cubeId}</td>
                <td>
                  {ruleLabel(measure.aggregation.default)}
                  {(measure.aggregation.overrides?.length ?? 0) > 0 ? ' with overrides' : ''}
                </td>
                <td>{measure.editable ? 'Yes' : 'No'}</td>
                <td>{formatMeasureValue(-1234.5, measure.numberFormat)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
