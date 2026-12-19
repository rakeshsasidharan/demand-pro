import type { MeasureDefinition } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { InfoIcon, RulerIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { CodeBadge } from '../components/code_badge';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions } from '../components/row_actions';
import { DeleteMeasureDialog } from './delete_dialogs';
import { RULES } from './measure_rules';
import { MODEL_KEY } from './use_admin_mutation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

const ruleLabel = (rule: string): string =>
  RULES.find((entry) => entry.rule === rule)?.label ?? rule;

export const measurePath = (measure: Pick<MeasureDefinition, 'id'>): string =>
  `/admin/measures/${encodeURIComponent(measure.id)}`;

/** The default rule, with a note when dimensions have a rule of their own. */
const ruleText = (measure: MeasureDefinition): string =>
  `${ruleLabel(measure.aggregation.default)}${
    (measure.aggregation.overrides?.length ?? 0) > 0 ? ' with overrides' : ''
  }`;

type Open = { measure: MeasureDefinition; trigger: HTMLButtonElement | null } | undefined;

/**
 * `/admin/measures` (UI spec §10.10): every measure in a `DataTable` with its cube, rule and an
 * example of its number format. A measure is created and edited on its own page.
 */
export function MeasuresPage() {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<Open>();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading measures" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="Measures could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }
  const cubes = new Map(query.data.cubes.map((cube) => [cube.id, cube.name]));
  const measures = [...query.data.measures].sort((a, b) => a.displayOrder - b.displayOrder);
  const hasCubes = query.data.cubes.length > 0;

  const columns: readonly DataTableColumn<MeasureDefinition>[] = [
    {
      id: 'code',
      header: 'Code',
      value: (measure) => measure.code,
      cell: (measure) => <CodeBadge code={measure.code} />,
    },
    {
      id: 'cube',
      header: 'Cube',
      value: (measure) => cubes.get(measure.cubeId) ?? measure.cubeId,
      cell: (measure) => (
        <span className="block max-w-40 truncate">
          {cubes.get(measure.cubeId) ?? measure.cubeId}
        </span>
      ),
    },
    {
      id: 'rule',
      header: 'Rule',
      value: ruleText,
      cell: (measure) => <Badge variant="secondary">{ruleText(measure)}</Badge>,
    },
    {
      id: 'editable',
      header: 'Editable',
      sortable: false,
      value: (measure) => (measure.editable ? 'Yes' : 'No'),
      cell: (measure) =>
        measure.editable ? (
          <Badge variant="secondary">Yes</Badge>
        ) : (
          <Badge variant="outline">No</Badge>
        ),
    },
  ];

  const newMeasure = hasCubes ? (
    <Button asChild>
      <Link to="/admin/measures/new">
        <PlusIcon aria-hidden="true" />
        New measure
      </Link>
    </Button>
  ) : undefined;
  return (
    <PageContainer>
      <PageHeader
        title="Measures"
        description="The numbers planners see and edit, and how each one adds up."
        actions={newMeasure}
      />
      {hasCubes ? null : (
        <Alert role="note">
          <InfoIcon aria-hidden="true" />
          <AlertTitle>Create a cube first</AlertTitle>
          <AlertDescription>
            <p>
              A measure belongs to a cube. Create a cube under <Link to="/admin/cubes">Cubes</Link>{' '}
              first.
            </p>
          </AlertDescription>
        </Alert>
      )}
      <DataTable
        label="Measures"
        data={measures}
        getRowId={(measure) => measure.id}
        name={{ header: 'Name', value: (measure) => measure.name, href: measurePath }}
        columns={columns}
        actions={(measure) => (
          <RowActions
            name={measure.name}
            actions={[
              { label: 'Edit', onSelect: () => void navigate(measurePath(measure)) },
              {
                label: 'Delete',
                destructive: true,
                onSelect: (trigger) => setDeleting({ measure, trigger }),
              },
            ]}
          />
        )}
        empty={{
          icon: <RulerIcon aria-hidden="true" />,
          title: 'No measures yet',
          description: 'Create a measure, such as Units or Revenue, to show on a worksheet.',
          action: newMeasure,
        }}
      />
      {deleting === undefined ? null : (
        <DeleteMeasureDialog
          id={deleting.measure.id}
          name={deleting.measure.name}
          open
          returnFocus={deleting.trigger}
          onOpenChange={(next) => setDeleting(next ? deleting : undefined)}
        />
      )}
    </PageContainer>
  );
}
