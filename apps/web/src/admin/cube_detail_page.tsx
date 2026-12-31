import {
  isAttributeModelResponse,
  type AttributeMembersPayload,
  type ReadCube,
} from '@demandpro/domain';
import { useQueries, useQuery } from '@tanstack/react-query';
import { PencilIcon, SearchXIcon } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { CodeBadge } from '../components/code_badge';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { dimensionPath } from './cubes_page';
import { DeleteCubeDialog, RenameCubeDialog } from './cube_dialogs';
import { combineMembers, IntersectionsCard, selectMembers } from './cube_intersections';
import { ImportPanel } from './import_panel';
import { attributeMembersKey, useAdminModel } from './admin_model';
import { allMemberId, mainItemsAsMembers } from './main_items';
import { membersKey } from './use_admin_mutation';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';

export const intersectionsKey = (cubeId: string) => ['intersections', cubeId] as const;

/**
 * `/admin/cubes/:cubeId` (UI spec §10.10): the header, the Dimensions card, the Intersections
 * card with its table and "Add intersections", the CSV import and the Danger zone.
 */
export function CubeDetailPage() {
  const { cubeId = '' } = useParams();
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // The buttons that open the dialogs: focus goes back to them when a dialog closes.
  const [renameButton, setRenameButton] = useState<HTMLButtonElement | null>(null);
  const [deleteButton, setDeleteButton] = useState<HTMLButtonElement | null>(null);
  const model = useAdminModel();
  const attributeFormat = model.data !== undefined && isAttributeModelResponse(model.data);
  const cube = model.data?.cubes.find((candidate) => candidate.id === cubeId);
  const count = useQuery({
    queryKey: intersectionsKey(cubeId),
    queryFn: ({ signal }) => endpoints.intersections(cubeId, signal),
    enabled: cube !== undefined,
  });
  // On the attribute model a dimension's main items stand under one All member (D17).
  const members = useQueries({
    queries: (cube?.dimensionIds ?? []).map((dimensionId) =>
      attributeFormat
        ? {
            queryKey: attributeMembersKey(dimensionId),
            queryFn: ({ signal }: { signal: AbortSignal }) =>
              endpoints.attributeMembers(dimensionId, signal),
            select: (payload: AttributeMembersPayload) =>
              selectMembers({ modelVersion: 0, dimensionId, members: mainItemsAsMembers(payload) }),
          }
        : {
            queryKey: membersKey(dimensionId),
            queryFn: ({ signal }: { signal: AbortSignal }) =>
              endpoints.members(dimensionId, signal),
            select: selectMembers,
          },
    ),
    combine: combineMembers,
  });

  if (model.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading cube" shape="detail" />
      </PageContainer>
    );
  }
  if (model.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="The cube could not be loaded"
          error={model.error}
          onRetry={() => void model.refetch()}
          retrying={model.isFetching}
        />
      </PageContainer>
    );
  }
  if (cube === undefined) {
    return (
      <PageContainer>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchXIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>Cube not found</EmptyTitle>
            <EmptyDescription>It may have been deleted, or the link is wrong.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild variant="outline">
              <Link to="/admin/cubes">Back to cubes</Link>
            </Button>
          </EmptyContent>
        </Empty>
      </PageContainer>
    );
  }
  const dimensions = new Map(model.data.dimensions.map((dimension) => [dimension.id, dimension]));
  const names = new Map(model.data.dimensions.map((dimension) => [dimension.id, dimension.name]));
  const intersectionCount = count.data?.intersections.count;
  return (
    <PageContainer>
      <PageHeader
        title={cube.name}
        badges={<CodeBadge code={cube.code} />}
        description={dimensionPath(cube.dimensionIds.map((id) => names.get(id) ?? id))}
        actions={
          <Button ref={setRenameButton} variant="outline" onClick={() => setRenaming(true)}>
            <PencilIcon aria-hidden="true" />
            Rename cube
          </Button>
        }
      />
      <DimensionsCard cube={cube} dimensions={dimensions} />
      <IntersectionsCard
        cube={cube}
        dimensionNames={names}
        count={count}
        members={members}
        {...(attributeFormat
          ? {
              toRequest: (selections: string[][]) =>
                selections.map((chosen, index) => {
                  const dimensionId = cube.dimensionIds[index] ?? '';
                  const tree = members.data?.[index]?.tree;
                  // All is not a main item: it stands for every main item of the dimension.
                  return chosen.includes(allMemberId(dimensionId)) && tree !== undefined
                    ? [...tree.byId.values()]
                        .filter((node) => node.id !== allMemberId(dimensionId))
                        .map((node) => node.id)
                    : chosen;
                }),
            }
          : {})}
      />
      <ImportPanel
        type="intersections"
        cubeCode={cube.code}
        heading="Import intersections from CSV"
        columns={
          cube.dimensionIds.map((id) => names.get(id) ?? id).join(', ') +
          ' (one column per cube dimension, holding member codes)'
        }
        fileLabel="Intersections CSV file"
        refreshKeys={[intersectionsKey(cube.id)]}
      />
      <ImportPanel
        type="holds"
        cubeCode={cube.code}
        heading="Import held cells from CSV"
        columns={
          'scenario_code, measure_code, ' +
          cube.dimensionIds.map((id) => dimensions.get(id)?.code ?? id).join(', ') +
          ', then one column per week (1 marks a held cell, an empty cell leaves its hold as it is)'
        }
        fileLabel="Holds CSV file"
        refreshKeys={[]}
      />
      <Card className="border-destructive/50">
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            Danger zone
          </CardTitle>
          <CardDescription>
            Deleting a cube removes its intersections. It is refused while measures or values still
            use the cube.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            ref={setDeleteButton}
            variant="outline"
            className="border-destructive/50 text-destructive hover:text-destructive"
            onClick={() => setDeleting(true)}
          >
            Delete cube
          </Button>
        </CardContent>
      </Card>
      <RenameCubeDialog
        cube={cube}
        open={renaming}
        onOpenChange={setRenaming}
        returnFocus={renameButton}
      />
      <DeleteCubeDialog
        cube={cube}
        intersectionCount={intersectionCount}
        open={deleting}
        onOpenChange={setDeleting}
        returnFocus={deleteButton}
        onDeleted={() => void navigate('/admin/cubes')}
      />
    </PageContainer>
  );
}

/** Level names top to leaf on a tree model; the main item and attribute count on the attribute model. */
function describeDimension(
  dimension:
    | {
        levels?: ReadonlyArray<{ name: string }>;
        mainItem?: { name: string };
        attributes?: ReadonlyArray<{ name: string }>;
      }
    | undefined,
): string {
  if (dimension?.mainItem !== undefined) {
    const count = dimension.attributes?.length ?? 0;
    return `${dimension.mainItem.name} · ${count.toLocaleString()} ${count === 1 ? 'attribute' : 'attributes'}`;
  }
  return (dimension?.levels ?? []).map((level) => level.name).join(' › ');
}

/** The cube's dimensions in order, one `Item` each, with Time last (UI spec §10.4). */
function DimensionsCard({
  cube,
  dimensions,
}: {
  cube: ReadCube;
  dimensions: ReadonlyMap<
    string,
    {
      name: string;
      levels?: ReadonlyArray<{ name: string }>;
      mainItem?: { name: string };
      attributes?: ReadonlyArray<{ name: string }>;
    }
  >;
}) {
  const rows = cube.dimensionIds.map((id) => ({
    id,
    name: dimensions.get(id)?.name ?? id,
    levels: describeDimension(dimensions.get(id)),
  }));
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Dimensions
        </CardTitle>
        <CardDescription>The dimensions every intersection combines, in order.</CardDescription>
      </CardHeader>
      <CardContent>
        <ItemGroup aria-label="Cube dimensions" className="gap-2">
          {rows.map((row, index) => (
            <Item key={row.id} role="listitem" variant="outline" size="sm">
              <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                {index + 1}
              </ItemMedia>
              <ItemContent className="min-w-0">
                <ItemTitle className="w-full min-w-0">
                  <span className="truncate">{row.name}</span>
                </ItemTitle>
                {row.levels === '' ? null : (
                  <ItemDescription className="line-clamp-1">{row.levels}</ItemDescription>
                )}
              </ItemContent>
            </Item>
          ))}
          <Item role="listitem" variant="outline" size="sm">
            <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
              {rows.length + 1}
            </ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle className="w-full min-w-0">
                <span className="truncate">Time</span>
                <Badge variant="secondary">Always included</Badge>
              </ItemTitle>
            </ItemContent>
          </Item>
        </ItemGroup>
      </CardContent>
    </Card>
  );
}
