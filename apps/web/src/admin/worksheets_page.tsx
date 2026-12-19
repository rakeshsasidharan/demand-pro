import type { Worksheet } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { InfoIcon, PlusIcon, TableIcon } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions } from '../components/row_actions';
import { DeleteWorksheetDialog } from './delete_dialogs';
import { MODEL_KEY } from './use_admin_mutation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export const WORKSHEETS_KEY = ['worksheets'] as const;

export const worksheetAdminPath = (worksheet: Pick<Worksheet, 'id'>): string =>
  `/admin/worksheets/${encodeURIComponent(worksheet.id)}`;

export const worksheetPath = (worksheet: Pick<Worksheet, 'id'>): string =>
  `/worksheets/${encodeURIComponent(worksheet.id)}`;

type Open = { worksheet: Worksheet; trigger: HTMLButtonElement | null } | undefined;

/**
 * `/admin/worksheets` (UI spec §10.10): the worksheet definitions in a `DataTable`. A worksheet
 * is created and edited on its own page and opened from its row's menu.
 */
export function WorksheetsAdminPage() {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<Open>();
  const model = useQuery({ queryKey: MODEL_KEY, queryFn: ({ signal }) => endpoints.model(signal) });
  const worksheets = useQuery({
    queryKey: WORKSHEETS_KEY,
    queryFn: ({ signal }) => endpoints.worksheets(signal),
  });
  if (model.isPending || worksheets.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading worksheets" />
      </PageContainer>
    );
  }
  const failed = model.error ?? worksheets.error;
  if (failed !== null) {
    return (
      <PageContainer>
        <ErrorPage
          title="Worksheets could not be loaded"
          error={failed}
          onRetry={() => {
            void model.refetch();
            void worksheets.refetch();
          }}
          retrying={model.isFetching || worksheets.isFetching}
        />
      </PageContainer>
    );
  }
  const names = new Map(model.data?.dimensions.map((dimension) => [dimension.id, dimension.name]));
  const ready = (model.data?.measures.length ?? 0) > 0;
  const rowsOf = (worksheet: Worksheet): string =>
    worksheet.rowDimensionIds.map((id) => names.get(id) ?? id).join(' › ');

  const columns: readonly DataTableColumn<Worksheet>[] = [
    {
      id: 'rows',
      header: 'Rows',
      value: rowsOf,
      cell: (worksheet) => (
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="block max-w-64 truncate">{rowsOf(worksheet)}</span>
          </TooltipTrigger>
          <TooltipContent>{rowsOf(worksheet)}</TooltipContent>
        </Tooltip>
      ),
    },
    {
      id: 'measures',
      header: 'Measures',
      align: 'end',
      value: (worksheet) => worksheet.measureIds.length,
    },
  ];

  const newWorksheet = ready ? (
    <Button asChild>
      <Link to="/admin/worksheets/new">
        <PlusIcon aria-hidden="true" />
        New worksheet
      </Link>
    </Button>
  ) : undefined;
  return (
    <PageContainer>
      <PageHeader
        title="Worksheets"
        description="The views planners work in: rows, slicers, measures and the horizon."
        actions={newWorksheet}
      />
      {ready ? null : (
        <Alert role="note">
          <InfoIcon aria-hidden="true" />
          <AlertTitle>Create a measure first</AlertTitle>
          <AlertDescription>
            <p>
              A worksheet shows measures. Create a measure under{' '}
              <Link to="/admin/measures">Measures</Link> first.
            </p>
          </AlertDescription>
        </Alert>
      )}
      <DataTable
        label="Worksheets"
        data={worksheets.data ?? []}
        getRowId={(worksheet) => worksheet.id}
        name={{ header: 'Name', value: (worksheet) => worksheet.name, href: worksheetAdminPath }}
        columns={columns}
        actions={(worksheet) => (
          <RowActions
            name={worksheet.name}
            actions={[
              { label: 'Edit', onSelect: () => void navigate(worksheetAdminPath(worksheet)) },
              { label: 'Open worksheet', onSelect: () => void navigate(worksheetPath(worksheet)) },
              {
                label: 'Delete',
                destructive: true,
                onSelect: (trigger) => setDeleting({ worksheet, trigger }),
              },
            ]}
          />
        )}
        empty={{
          icon: <TableIcon aria-hidden="true" />,
          title: 'No worksheets yet',
          description: 'Create a worksheet to give planners a view of their measures.',
          action: newWorksheet,
        }}
      />
      {deleting === undefined ? null : (
        <DeleteWorksheetDialog
          id={deleting.worksheet.id}
          name={deleting.worksheet.name}
          open
          returnFocus={deleting.trigger}
          onOpenChange={(next) => setDeleting(next ? deleting : undefined)}
        />
      )}
    </PageContainer>
  );
}
