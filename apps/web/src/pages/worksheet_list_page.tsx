import { useQuery } from '@tanstack/react-query';
import { Info } from 'lucide-react';
import { Link } from 'react-router';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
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
        <Alert role="note">
          <Info aria-hidden="true" />
          <AlertDescription>
            No worksheets have been set up yet. An admin can create one in Admin › Worksheets.
          </AlertDescription>
        </Alert>
      ) : (
        <ul className="grid list-none gap-3 pl-0 sm:grid-cols-2 lg:grid-cols-3">
          {query.data.map((worksheet) => (
            <li key={worksheet.id}>
              <Link
                to={`/worksheets/${encodeURIComponent(worksheet.id)}`}
                className="block no-underline"
              >
                <Card className="h-full transition-colors hover:bg-accent/50">
                  <CardHeader>
                    <CardTitle>{worksheet.name}</CardTitle>
                  </CardHeader>
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
