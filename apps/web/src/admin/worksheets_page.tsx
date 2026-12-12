import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MODEL_KEY } from './use_admin_mutation';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

export const WORKSHEETS_KEY = ['worksheets'] as const;

/** `/admin/worksheets`: the worksheet definitions, each with a link to open it. */
export function WorksheetsAdminPage() {
  const endpoints = useEndpoints();
  const model = useQuery({ queryKey: MODEL_KEY, queryFn: ({ signal }) => endpoints.model(signal) });
  const worksheets = useQuery({
    queryKey: WORKSHEETS_KEY,
    queryFn: ({ signal }) => endpoints.worksheets(signal),
  });
  if (model.isPending || worksheets.isPending) {
    return <PageSkeleton label="Loading worksheets" />;
  }
  const failed = model.error ?? worksheets.error;
  if (failed !== null) {
    return (
      <ErrorPage
        title="Worksheets could not be loaded"
        error={failed}
        onRetry={() => {
          void model.refetch();
          void worksheets.refetch();
        }}
        retrying={model.isFetching || worksheets.isFetching}
      />
    );
  }
  const names = new Map(model.data?.dimensions.map((dimension) => [dimension.id, dimension.name]));
  const ready = (model.data?.measures.length ?? 0) > 0;
  return (
    <section aria-labelledby="worksheets-admin-heading">
      <p>
        <Link to="/admin">Model administration</Link>
      </p>
      <h2 id="worksheets-admin-heading">Worksheets</h2>
      {ready ? (
        <p>
          <Link to="/admin/worksheets/new">New worksheet</Link>
        </p>
      ) : (
        <p role="note">
          A worksheet shows measures. Create a measure under{' '}
          <Link to="/admin/measures">Measures</Link> first.
        </p>
      )}
      {worksheets.data?.length === 0 ? (
        <p>No worksheets yet.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Name</TableHead>
              <TableHead scope="col">Rows</TableHead>
              <TableHead scope="col">Measures</TableHead>
              <TableHead scope="col">
                <span className="sr-only">Open</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {worksheets.data?.map((worksheet) => (
              <TableRow key={worksheet.id}>
                <TableHead scope="row">
                  <Link to={`/admin/worksheets/${encodeURIComponent(worksheet.id)}`}>
                    {worksheet.name}
                  </Link>
                </TableHead>
                <TableCell>
                  {worksheet.rowDimensionIds.map((id) => names.get(id) ?? id).join(' › ')}
                </TableCell>
                <TableCell>{worksheet.measureIds.length}</TableCell>
                <TableCell>
                  <Link to={`/worksheets/${encodeURIComponent(worksheet.id)}`}>
                    Open {worksheet.name}
                  </Link>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
