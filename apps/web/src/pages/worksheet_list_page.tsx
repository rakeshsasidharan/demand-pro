import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';

export function WorksheetListPage() {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: ['worksheets'],
    queryFn: ({ signal }) => endpoints.worksheets(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading worksheets" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="Worksheets could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  return (
    <section aria-labelledby="worksheets-heading">
      <h2 id="worksheets-heading">Worksheets</h2>
      {query.data.length === 0 ? (
        <p>No worksheets have been set up yet. An admin can create one in Admin › Worksheets.</p>
      ) : (
        <ul>
          {query.data.map((worksheet) => (
            <li key={worksheet.id}>
              <Link to={`/worksheets/${encodeURIComponent(worksheet.id)}`}>{worksheet.name}</Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
