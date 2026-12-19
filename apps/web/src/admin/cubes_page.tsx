import type { ReadCube } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { LayersIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions, type RowAction } from '../components/row_actions';
import { DeleteCubeDialog, NewCubeDialog, RenameCubeDialog } from './cube_dialogs';
import { MODEL_KEY } from './use_admin_mutation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

export const cubePath = (cube: Pick<ReadCube, 'id'>): string =>
  `/admin/cubes/${encodeURIComponent(cube.id)}`;

/** The cube's dimensions in order, then Time, which every cube has: "Product × Location × Time". */
export const dimensionPath = (names: readonly string[]): string => [...names, 'Time'].join(' × ');

/** How many dimension badges a row shows before the rest collapse into "+n". */
const VISIBLE_BADGES = 2;

/** The dimensions of a cube as `Badge`s on one line, with the whole list in a tooltip. */
function DimensionBadges({ names }: { names: readonly string[] }) {
  const shown = names.slice(0, VISIBLE_BADGES);
  const hidden = names.length - shown.length;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex max-w-80 items-center gap-1">
          {shown.map((name) => (
            <Badge key={name} variant="secondary" className="max-w-24 shrink-0">
              <span className="truncate">{name}</span>
            </Badge>
          ))}
          {hidden > 0 ? <Badge variant="outline">+{hidden}</Badge> : null}
          <Badge variant="outline" className="shrink-0">
            Time
          </Badge>
        </span>
      </TooltipTrigger>
      <TooltipContent>{dimensionPath(names)}</TooltipContent>
    </Tooltip>
  );
}

type Open =
  { kind: 'rename' | 'delete'; cube: ReadCube; trigger: HTMLButtonElement | null } | undefined;

/** `/admin/cubes`: every cube in a `DataTable`, created in a `Dialog` (UI spec §10.10). */
export function CubesPage() {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  // The button that opened "New cube", which gets focus back when the dialog closes.
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState<Open>();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading cubes" shape="table" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="Cubes could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }
  const names = new Map(query.data.dimensions.map((dimension) => [dimension.id, dimension.name]));
  const namesOf = (cube: ReadCube): string[] => cube.dimensionIds.map((id) => names.get(id) ?? id);
  const standard = query.data.dimensions
    .filter((dimension) => dimension.kind === 'standard')
    .map(({ id, name }) => ({ id, name }));

  const columns: readonly DataTableColumn<ReadCube>[] = [
    {
      id: 'dimensions',
      header: 'Dimensions',
      value: (cube) => dimensionPath(namesOf(cube)),
      cell: (cube) => <DimensionBadges names={namesOf(cube)} />,
    },
  ];

  function actionsFor(cube: ReadCube): RowAction[] {
    return [
      { label: 'Open', onSelect: () => void navigate(cubePath(cube)) },
      { label: 'Rename', onSelect: (trigger) => setOpen({ kind: 'rename', cube, trigger }) },
      {
        label: 'Delete',
        destructive: true,
        onSelect: (trigger) => setOpen({ kind: 'delete', cube, trigger }),
      },
    ];
  }

  const newCube = (
    <Button
      onClick={(event) => {
        setOpener(event.currentTarget);
        setCreating(true);
      }}
    >
      <PlusIcon aria-hidden="true" />
      New cube
    </Button>
  );
  return (
    <PageContainer>
      <PageHeader
        title="Cubes"
        description="Which dimensions combine, and the intersections that hold values."
        actions={newCube}
      />
      <DataTable
        label="Cubes"
        data={query.data.cubes}
        getRowId={(cube) => cube.id}
        name={{ header: 'Name', value: (cube) => cube.name, href: cubePath }}
        columns={columns}
        actions={(cube) => <RowActions name={cube.name} actions={actionsFor(cube)} />}
        empty={{
          icon: <LayersIcon aria-hidden="true" />,
          title: 'No cubes yet',
          description: 'Create a cube by choosing the dimensions it combines.',
          action: newCube,
        }}
      />
      <NewCubeDialog
        dimensions={standard}
        open={creating}
        onOpenChange={setCreating}
        returnFocus={opener}
      />
      {open?.kind === 'rename' ? (
        <RenameCubeDialog
          cube={open.cube}
          open
          returnFocus={open.trigger}
          onOpenChange={(next) => setOpen(next ? open : undefined)}
        />
      ) : null}
      {open?.kind === 'delete' ? (
        <DeleteCubeDialog
          cube={open.cube}
          open
          returnFocus={open.trigger}
          onOpenChange={(next) => setOpen(next ? open : undefined)}
        />
      ) : null}
    </PageContainer>
  );
}
