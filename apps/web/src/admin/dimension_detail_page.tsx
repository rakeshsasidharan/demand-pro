import { isAttributeModelResponse, type Dimension, type ModelResponse } from '@demandpro/domain';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { InfoIcon, SearchXIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { AttributeDimensionDetail } from '../components/attribute_dimension_detail';
import type { Endpoints } from '../api/endpoints';
import { CodeBadge } from '../components/code_badge';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions } from '../components/row_actions';
import { DeleteDimensionDialog, plural, RenameDimensionDialog } from './dimension_dialogs';
import { ImportPanel } from './import_panel';
import { LevelEditor } from './level_editor';
import { buildMemberTree, membersPerLevel, membersSampleCsv } from './member_tree';
import { MemberTreeEditor } from './member_tree_editor';
import { membersKey } from './use_admin_mutation';
import { useAdminModel } from './admin_model';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const TABS = ['levels', 'members', 'import'] as const;
type Tab = (typeof TABS)[number];

const isTab = (value: string | null): value is Tab =>
  value !== null && (TABS as readonly string[]).includes(value);

type MembersQuery = UseQueryResult<Awaited<ReturnType<Endpoints['members']>>>;

type OpenDialog = { kind: 'rename' | 'delete'; trigger: HTMLButtonElement | null } | undefined;

/**
 * `/admin/dimensions/:dimensionId` (UI spec §10.10), in the format of the head model: on the
 * attribute model the Attributes, Members and Import tabs (D27); on a tree model, until it is
 * converted (tech spec §4.6), the Levels, Members and Import tabs. The open tab is kept in the
 * URL (`?tab=members`), so it survives a reload and can be linked to.
 */
export function DimensionDetailPage() {
  const { dimensionId = '' } = useParams();
  const model = useAdminModel();
  if (model.isPending) {
    return (
      <PageContainer width="wide">
        <PageSkeleton label="Loading dimension" />
      </PageContainer>
    );
  }
  if (model.isError) {
    return (
      <PageContainer width="wide">
        <ErrorPage
          title="The dimension could not be loaded"
          error={model.error}
          onRetry={() => void model.refetch()}
          retrying={model.isFetching}
        />
      </PageContainer>
    );
  }
  const data = model.data;
  if (isAttributeModelResponse(data)) {
    return <AttributeDimensionDetail key={dimensionId} model={data} dimensionId={dimensionId} />;
  }
  return <TreeDimensionDetail key={dimensionId} model={data} dimensionId={dimensionId} />;
}

/** The detail page of a dimension of a tree model: Levels, Members and Import. */
function TreeDimensionDetail({
  model,
  dimensionId,
}: {
  model: ModelResponse;
  dimensionId: string;
}) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [dialog, setDialog] = useState<OpenDialog>();
  const dimension = model.dimensions.find((candidate) => candidate.id === dimensionId);
  const isTime = dimension?.kind === 'time';
  const members = useQuery({
    queryKey: membersKey(dimensionId),
    queryFn: ({ signal }) => endpoints.members(dimensionId, signal),
    enabled: dimension !== undefined && !isTime,
  });
  const counts = useMemo(
    () =>
      members.data === undefined || dimension === undefined
        ? undefined
        : membersPerLevel(buildMemberTree(members.data.members), dimension.levels.length),
    [members.data, dimension],
  );

  if (dimension === undefined) {
    return (
      <PageContainer>
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchXIcon aria-hidden="true" />
            </EmptyMedia>
            <EmptyTitle>Dimension not found</EmptyTitle>
            <EmptyDescription>It may have been deleted, or the link is wrong.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild variant="outline">
              <Link to="/admin/dimensions">Back to dimensions</Link>
            </Button>
          </EmptyContent>
        </Empty>
      </PageContainer>
    );
  }

  const requested = searchParams.get('tab');
  const tab: Tab = isTime ? 'levels' : isTab(requested) ? requested : 'levels';
  const memberCount = counts === undefined ? undefined : counts.slice(1).reduce((a, b) => a + b, 0);
  const description = [
    plural(dimension.levels.length, 'level'),
    ...(memberCount === undefined ? [] : [plural(memberCount, 'member')]),
  ].join(' · ');

  function selectTab(next: string): void {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === 'levels') {
          params.delete('tab');
        } else {
          params.set('tab', next);
        }
        return params;
      },
      { replace: true },
    );
  }

  return (
    <PageContainer width="wide">
      <PageHeader
        title={dimension.name}
        badges={
          <>
            <CodeBadge code={dimension.code} />
            {isTime ? <Badge variant="secondary">Time</Badge> : null}
          </>
        }
        description={description}
        actions={
          isTime ? undefined : (
            <RowActions
              name={dimension.name}
              actions={[
                { label: 'Rename', onSelect: (trigger) => setDialog({ kind: 'rename', trigger }) },
                {
                  label: 'Delete',
                  destructive: true,
                  onSelect: (trigger) => setDialog({ kind: 'delete', trigger }),
                },
              ]}
            />
          )
        }
      />
      {isTime ? (
        <Alert role="note" className="max-w-3xl">
          <InfoIcon aria-hidden="true" />
          <AlertTitle>Generated from the time configuration</AlertTitle>
          <AlertDescription>
            <p>
              Its levels and members cannot be edited here. Change the calendar in{' '}
              <Link to="/admin/time">Admin › Time</Link>.
            </p>
          </AlertDescription>
        </Alert>
      ) : null}
      <Tabs value={tab} onValueChange={selectTab} className="gap-6">
        <TabsList>
          <TabsTrigger value="levels">Levels</TabsTrigger>
          {isTime ? null : <TabsTrigger value="members">Members</TabsTrigger>}
          {isTime ? null : <TabsTrigger value="import">Import</TabsTrigger>}
        </TabsList>
        <TabsContent value="levels">
          <LevelEditor dimension={dimension} counts={counts} readOnly={isTime} />
        </TabsContent>
        {isTime ? null : (
          <TabsContent value="members">
            <MembersTab dimension={dimension} members={members} />
          </TabsContent>
        )}
        {isTime ? null : (
          <TabsContent value="import">
            <ImportPanel
              type="members"
              heading="Import members from CSV"
              columns="dimension_code, code, name, parent_code, depth, sort_order, attributes"
              fileLabel="Members CSV file"
              refreshKeys={[membersKey(dimension.id)]}
              sample={{
                fileName: `${dimension.code.toLowerCase()}_members_sample.csv`,
                csv: membersSampleCsv(dimension),
              }}
            />
          </TabsContent>
        )}
      </Tabs>
      {dialog?.kind === 'rename' ? (
        <RenameDimensionDialog
          dimension={dimension}
          open
          returnFocus={dialog.trigger}
          onOpenChange={(next) => setDialog(next ? dialog : undefined)}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteDimensionDialog
          dimension={dimension}
          memberCount={memberCount}
          open
          returnFocus={dialog.trigger}
          onOpenChange={(next) => setDialog(next ? dialog : undefined)}
          onDeleted={() => void navigate('/admin/dimensions')}
        />
      ) : null}
    </PageContainer>
  );
}

function MembersTab({ dimension, members }: { dimension: Dimension; members: MembersQuery }) {
  if (members.isPending) {
    return <PageSkeleton label="Loading members" />;
  }
  if (members.isError) {
    return (
      <ErrorPage
        title="Members could not be loaded"
        error={members.error}
        onRetry={() => void members.refetch()}
        retrying={members.isFetching}
      />
    );
  }
  return <MemberTreeEditor dimension={dimension} members={members.data.members} />;
}
