import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MODEL_KEY } from './use_admin_mutation';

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
        <table>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Rows</th>
              <th scope="col">Measures</th>
              <th scope="col">
                <span className="visually-hidden">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {worksheets.data?.map((worksheet) => (
              <tr key={worksheet.id}>
                <th scope="row">
                  <Link to={`/admin/worksheets/${encodeURIComponent(worksheet.id)}`}>
                    {worksheet.name}
                  </Link>
                </th>
                <td>{worksheet.rowDimensionIds.map((id) => names.get(id) ?? id).join(' › ')}</td>
                <td>{worksheet.measureIds.length}</td>
                <td>
                  <Link to={`/worksheets/${encodeURIComponent(worksheet.id)}`}>
                    Open {worksheet.name}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
