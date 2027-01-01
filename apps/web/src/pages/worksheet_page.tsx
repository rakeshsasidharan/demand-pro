import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { Link, useParams } from 'react-router';
import { ApiError } from '../api/api_error';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { NotConverted } from '../components/not_converted';
import { PageSkeleton } from '../components/page_skeleton';
import { WorksheetView } from './worksheet_view';
import { recordWorksheetOpened } from '../shell/recent_worksheets';

export function WorksheetPage() {
  const { worksheetId = '' } = useParams();
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: ['worksheet', worksheetId],
    queryFn: ({ signal }) => endpoints.anyWorksheet(worksheetId, signal),
  });
  const loaded = query.isSuccess;
  useEffect(() => {
    if (loaded && worksheetId !== '') {
      recordWorksheetOpened(worksheetId);
    }
  }, [loaded, worksheetId]);
  if (query.isPending) {
    return <PageSkeleton label="Loading worksheet" />;
  }
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.status === 404) {
      return (
        <section aria-labelledby="missing-heading">
          <h2 id="missing-heading">Worksheet not found</h2>
          <p>
            This worksheet does not exist or was deleted. <Link to="/">Back to worksheets</Link>
          </p>
        </section>
      );
    }
    return (
      <ErrorPage
        title="The worksheet could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  return (
    <section aria-labelledby="worksheet-heading">
      <h2 id="worksheet-heading">{query.data.name}</h2>
      {'rows' in query.data ? (
        <WorksheetView worksheet={query.data} />
      ) : (
        <NotConverted title="This worksheet cannot open yet" opens="Worksheets" />
      )}
    </section>
  );
}
