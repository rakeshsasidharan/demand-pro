import type {
  AttributeDimension,
  AttributeModelDimension,
  AttributeModelResponse,
} from '@demandpro/domain';
import { useQueries } from '@tanstack/react-query';
import { NetworkIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { attributeMembersKey } from '../admin/admin_model';
import { plural } from '../admin/dimension_dialogs';
import { attributesByName } from '../admin/main_items';
import { CodeBadge } from './code_badge';
import { DataTable, type DataTableColumn } from './data_table';
import { DeleteAttributeDimensionDialog } from './delete_attribute_dimension_dialog';
import { NewAttributeDimensionDialog } from './new_attribute_dimension_dialog';
import { PageContainer } from './page_container';
import { PageHeader } from './page_header';
import { RenameAttributeDimensionDialog } from './rename_attribute_dimension_dialog';
import { RowActions, type RowAction } from './row_actions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export const attributeDimensionPath = (dimension: Pick<AttributeModelDimension, 'id'>): string =>
  `/admin/dimensions/${encodeURIComponent(dimension.id)}`;

type Open =
  | { kind: 'rename' | 'delete'; dimension: AttributeDimension; trigger: HTMLButtonElement | null }
  | undefined;

export interface AttributeDimensionListProps {
  readonly model: AttributeModelResponse;
}

/**
 * `/admin/dimensions` on the attribute model (UI spec §10.10): a `DataTable` of Name, Code,
 * Attributes (the names in a `Tooltip`), Main items and Kind, with "New dimension" in a `Dialog`.
 */
export function AttributeDimensionList({ model }: AttributeDimensionListProps) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<Open>();
  const standard = model.dimensions.filter(
    (dimension): dimension is AttributeDimension => dimension.kind === 'standard',
  );
  const itemCounts = useQueries({
    queries: standard.map((dimension) => ({
      queryKey: attributeMembersKey(dimension.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        endpoints.attributeMembers(dimension.id, signal),
    })),
    combine: (results) =>
      new Map(
        results.flatMap((result, index) =>
          result.data === undefined
            ? []
            : [[standard[index]?.id ?? '', result.data.ids.length] as const],
        ),
      ),
  });

  const columns: readonly DataTableColumn<AttributeModelDimension>[] = [
    {
      id: 'code',
      header: 'Code',
      value: (dimension) => dimension.code,
      cell: (dimension) => <CodeBadge code={dimension.code} />,
    },
    {
      id: 'attributes',
      header: 'Attributes',
      align: 'end',
      value: (dimension) => (dimension.kind === 'standard' ? dimension.attributes.length : -1),
      cell: (dimension) =>
        dimension.kind === 'standard' ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="tabular-nums">
                {plural(dimension.attributes.length, 'attribute')}
              </span>
            </TooltipTrigger>
            <TooltipContent>
              {dimension.attributes.length === 0
                ? 'No attributes yet'
                : attributesByName(dimension.attributes)
                    .map((attribute) => attribute.name)
                    .join(', ')}
            </TooltipContent>
          </Tooltip>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      id: 'items',
      header: 'Main items',
      align: 'end',
      value: (dimension) => itemCounts.get(dimension.id) ?? -1,
      cell: (dimension) => {
        const count = itemCounts.get(dimension.id);
        return dimension.kind === 'time' || count === undefined ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <span className="tabular-nums">{count.toLocaleString()}</span>
        );
      },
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

  /** The time dimension is generated: it can be opened, never renamed or deleted here. */
  function actionsFor(dimension: AttributeModelDimension): RowAction[] {
    const actions: RowAction[] = [
      { label: 'Open', onSelect: () => void navigate(attributeDimensionPath(dimension)) },
    ];
    if (dimension.kind === 'standard') {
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
        description="What plans are broken down by: each dimension's main items and their attributes."
        actions={newDimension}
      />
      <DataTable
        label="Dimensions"
        data={model.dimensions}
        getRowId={(dimension) => dimension.id}
        name={{
          header: 'Name',
          value: (dimension) => dimension.name,
          href: attributeDimensionPath,
        }}
        columns={columns}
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
      <NewAttributeDimensionDialog open={creating} onOpenChange={setCreating} />
      {open?.kind === 'rename' ? (
        <RenameAttributeDimensionDialog
          dimension={open.dimension}
          open
          returnFocus={open.trigger}
          onOpenChange={(next) => setOpen(next ? open : undefined)}
        />
      ) : null}
      {open?.kind === 'delete' ? (
        <DeleteAttributeDimensionDialog
          dimension={open.dimension}
          itemCount={itemCounts.get(open.dimension.id)}
          open
          returnFocus={open.trigger}
          onOpenChange={(next) => setOpen(next ? open : undefined)}
        />
      ) : null}
    </PageContainer>
  );
}
