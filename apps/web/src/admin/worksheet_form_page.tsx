import { isAttributeModelResponse } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { AttributeWorksheetForm } from '../components/attribute_worksheet_form';
import { ErrorPage } from '../components/error_page';
import { NotConverted } from '../components/not_converted';
import { PageContainer } from '../components/page_container';
import { PageSkeleton } from '../components/page_skeleton';
import { useAdminModel, useAdminWorksheets } from './admin_model';
import {
  draftFromAttributeWorksheet,
  emptyAttributeWorksheetDraft,
  type Period,
} from './attribute_worksheet_rules';
import { MissingObject } from './missing_object';

/** `/admin/worksheets/new` and `/admin/worksheets/:worksheetId`. */
export function WorksheetFormPage() {
  const { worksheetId } = useParams();
  const endpoints = useEndpoints();
  const model = useAdminModel();
  const worksheets = useAdminWorksheets();
  const timeId = model.data?.dimensions.find((dimension) => dimension.kind === 'time')?.id;
  const periods = useQuery({
    queryKey: ['members', timeId],
    queryFn: ({ signal }) => endpoints.members(timeId ?? '', signal),
    enabled: timeId !== undefined,
    select: (response): Period[] =>
      response.members.ids.flatMap((id, index) => {
        const levelIndex = response.members.levelIndex[index] ?? 0;
        const startDate = response.members.attributes?.startDate?.[index];
        const endDate = response.members.attributes?.endDate?.[index];
        return levelIndex >= 1 && typeof startDate === 'string' && typeof endDate === 'string'
          ? [{ id, name: response.members.names[index] ?? id, levelIndex, startDate, endDate }]
          : [];
      }),
  });
  const queries = [model, worksheets, ...(timeId === undefined ? [] : [periods])];
  if (queries.some((query) => query.isPending)) {
    return (
      <PageContainer width="narrow">
        <PageSkeleton label="Loading the worksheet" />
      </PageContainer>
    );
  }
  const failed = queries.find((query) => query.isError);
  if (failed !== undefined) {
    return (
      <PageContainer width="narrow">
        <ErrorPage
          title="The worksheet could not be loaded"
          error={failed.error}
          onRetry={() => queries.forEach((query) => void query.refetch())}
        />
      </PageContainer>
    );
  }
  const data = model.data;
  if (data === undefined || !isAttributeModelResponse(data)) {
    return (
      <PageContainer width="narrow">
        <NotConverted title="This worksheet cannot open yet" opens="Worksheets" />
      </PageContainer>
    );
  }
  const found =
    worksheetId === undefined
      ? undefined
      : worksheets.data?.find((candidate) => candidate.id === worksheetId);
  const existing = found !== undefined && 'rows' in found ? found : undefined;
  if (worksheetId !== undefined && existing === undefined) {
    return (
      <MissingObject
        title="Worksheet not found"
        backTo="/admin/worksheets"
        backLabel="Back to worksheets"
      />
    );
  }
  return (
    <AttributeWorksheetForm
      key={existing?.id ?? 'new'}
      worksheetId={worksheetId}
      initial={
        existing === undefined
          ? emptyAttributeWorksheetDraft()
          : draftFromAttributeWorksheet(existing)
      }
      context={{
        dimensions: data.dimensions,
        cubes: data.cubes,
        measures: data.measures,
        periods: periods.data ?? [],
      }}
    />
  );
}
