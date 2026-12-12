import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { formatMeasureValue } from '../format/number_format';
import { RULES } from './measure_rules';
import { MODEL_KEY } from './use_admin_mutation';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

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
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">Code</TableHead>
              <TableHead scope="col">Cube</TableHead>
              <TableHead scope="col">Rule</TableHead>
              <TableHead scope="col">Editable</TableHead>
              <TableHead scope="col">Example</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {measures.map((measure) => (
              <TableRow key={measure.id}>
                <TableHead scope="row">
                  <Link to={`/admin/measures/${encodeURIComponent(measure.id)}`}>
                    {measure.name}
                  </Link>
                </TableHead>
                <TableCell>{measure.code}</TableCell>
                <TableCell>{cubes.get(measure.cubeId) ?? measure.cubeId}</TableCell>
                <TableCell>
                  {ruleLabel(measure.aggregation.default)}
                  {(measure.aggregation.overrides?.length ?? 0) > 0 ? ' with overrides' : ''}
                </TableCell>
                <TableCell>{measure.editable ? 'Yes' : 'No'}</TableCell>
                <TableCell>{formatMeasureValue(-1234.5, measure.numberFormat)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
