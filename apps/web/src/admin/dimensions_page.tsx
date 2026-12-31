import { isAttributeModelResponse, type Dimension } from '@demandpro/domain';
import { NetworkIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { AttributeDimensionList } from '../components/attribute_dimension_list';
import { CodeBadge } from '../components/code_badge';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions, type RowAction } from '../components/row_actions';
import {
  DeleteDimensionDialog,
  NewDimensionDialog,
  plural,
  RenameDimensionDialog,
} from './dimension_dialogs';
import { useAdminModel } from './admin_model';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export const dimensionPath = (dimension: Pick<Dimension, 'id'>): string =>
  `/admin/dimensions/${encodeURIComponent(dimension.id)}`;

/** Level names top to leaf, as one line. */
export const levelPath = (dimension: Pick<Dimension, 'levels'>): string =>
  dimension.levels.map((level) => level.name).join(' › ');

const COLUMNS: readonly DataTableColumn<Dimension>[] = [
  {
    id: 'code',
    header: 'Code',
    value: (dimension) => dimension.code,
    cell: (dimension) => <CodeBadge code={dimension.code} />,
  },
  {
    id: 'levels',
    header: 'Levels',
    value: (dimension) => dimension.levels.length,
    cell: (dimension) => (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="tabular-nums">{plural(dimension.levels.length, 'level')}</span>
        </TooltipTrigger>
        <TooltipContent>{levelPath(dimension)}</TooltipContent>
      </Tooltip>
    ),
    align: 'end',
  },
  {
    id: 'kind',
    header: 'Kind',
    value: (dimension) => (dimension.kind === 'time' ? 'Time' : 'Standard'),
    cell: (dimension) =>
      dimension.kind === 'time' ? (
        <Badge variant="secondary">Time</Badge>
      ) : (
        <span className="text-muted-foreground">Standard</span>
      ),
  },
];

type Open =
  | { kind: 'rename' | 'delete'; dimension: Dimension; trigger: HTMLButtonElement | null }
  | undefined;

/** `/admin/dimensions`: every dimension in a `DataTable`, created in a `Dialog` (UI spec §10.10). */
export function DimensionsPage() {
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<Open>();
  const query = useAdminModel();

  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading dimensions" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="Dimensions could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }

  const model = query.data;
  if (isAttributeModelResponse(model)) {
    return <AttributeDimensionList model={model} />;
  }

  /** The time dimension is generated: it can be opened, never renamed or deleted here. */
  function actionsFor(dimension: Dimension): RowAction[] {
    const actions: RowAction[] = [
      { label: 'Open', onSelect: () => void navigate(dimensionPath(dimension)) },
    ];
    if (dimension.kind !== 'time') {
      actions.push(
        { label: 'Rename', onSelect: (trigger) => setOpen({ kind: 'rename', dimension, trigger }) },
        {
          label: 'Delete',
          destructive: true,
          onSelect: (trigger) => setOpen({ kind: 'delete', dimension, trigger }),
        },
      );
    }
    return actions;
  }

  const newDimension = (
    <Button onClick={() => setCreating(true)}>
      <PlusIcon aria-hidden="true" />
      New dimension
    </Button>
  );
  return (
    <PageContainer>
      <PageHeader
        title="Dimensions"
        description="The hierarchies that cubes and worksheets are built from."
        actions={newDimension}
      />
      <DataTable
        label="Dimensions"
        data={model.dimensions}
        getRowId={(dimension) => dimension.id}
        name={{ header: 'Name', value: (dimension) => dimension.name, href: dimensionPath }}
        columns={COLUMNS}
        actions={(dimension) => (
          <RowActions name={dimension.name} actions={actionsFor(dimension)} />
        )}
        empty={{
          icon: <NetworkIcon aria-hidden="true" />,
          title: 'No dimensions yet',
          description: 'Create a dimension, such as Product or Location, to start building cubes.',
          action: newDimension,
        }}
      />
      <NewDimensionDialog open={creating} onOpenChange={setCreating} />
      {open?.kind === 'rename' ? (
        <RenameDimensionDialog
          dimension={open.dimension}
          open
          returnFocus={open.trigger}
          onOpenChange={(next) => setOpen(next ? open : undefined)}
        />
      ) : null}
      {open?.kind === 'delete' ? (
        <DeleteDimensionDialog
          dimension={open.dimension}
          open
          returnFocus={open.trigger}
          onOpenChange={(next) => setOpen(next ? open : undefined)}
        />
      ) : null}
    </PageContainer>
  );
}
