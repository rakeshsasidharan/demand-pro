import type {
  AttributeDimension,
  AttributeModelResponse,
  AttributeTimeDimensionView,
} from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { InfoIcon } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { useAttributeMembers } from '../admin/admin_model';
import { plural } from '../admin/dimension_dialogs';
import { ImportPanel } from '../admin/import_panel';
import { decodeMainItems, mainItemsSampleCsv } from '../admin/main_items';
import { MissingObject } from '../admin/missing_object';
import { membersKey } from '../admin/use_admin_mutation';
import { AttributesCard } from './attributes_card';
import { CodeBadge } from './code_badge';
import { DeleteAttributeDimensionDialog } from './delete_attribute_dimension_dialog';
import { ErrorPage } from './error_page';
import { MainItemsCard } from './main_items_card';
import { PageContainer } from './page_container';
import { PageHeader } from './page_header';
import { PageSkeleton } from './page_skeleton';
import { RenameAttributeDimensionDialog } from './rename_attribute_dimension_dialog';
import { RowActions } from './row_actions';
import { TimeLevelsCard } from './time_levels_card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const TABS = ['attributes', 'members', 'import'] as const;
type Tab = (typeof TABS)[number];
const isTab = (value: string | null): value is Tab =>
  value !== null && (TABS as readonly string[]).includes(value);

export interface AttributeDimensionDetailProps {
  readonly model: AttributeModelResponse;
  readonly dimensionId: string;
}

/**
 * `/admin/dimensions/:dimensionId` on the attribute model (UI spec §10.10): the header with the
 * code, the attribute and main item counts and the dimension's actions, then the Attributes,
 * Members and Import tabs (D27). The time dimension shows a notice and its read-only levels
 * (D3). The open tab is kept in the URL (`?tab=members`).
 */
export function AttributeDimensionDetail({ model, dimensionId }: AttributeDimensionDetailProps) {
  const dimension = model.dimensions.find((candidate) => candidate.id === dimensionId);
  if (dimension === undefined) {
    return (
      <MissingObject
        title="Dimension not found"
        backTo="/admin/dimensions"
        backLabel="Back to dimensions"
      />
    );
  }
  return dimension.kind === 'time' ? (
    <TimeDimension dimension={dimension} />
  ) : (
    <StandardDimension dimension={dimension} />
  );
}

/** The generated time dimension: never edited here (D3). */
function TimeDimension({ dimension }: { dimension: AttributeTimeDimensionView }) {
  const endpoints = useEndpoints();
  const members = useQuery({
    queryKey: membersKey(dimension.id),
    queryFn: ({ signal }) => endpoints.members(dimension.id, signal),
  });
  return (
    <PageContainer width="wide">
      <PageHeader
        title={dimension.name}
        badges={
          <>
            <CodeBadge code={dimension.code} />
            <Badge variant="secondary">Time</Badge>
          </>
        }
        description="Year › Quarter › Month › Week"
      />
      <Alert role="note" className="max-w-3xl">
        <InfoIcon aria-hidden="true" />
        <AlertTitle>Generated from the time configuration</AlertTitle>
        <AlertDescription>
          <p>
            Its levels and periods cannot be edited here. Change the calendar in{' '}
            <Link to="/admin/time">Admin › Time</Link>.
          </p>
        </AlertDescription>
      </Alert>
      {members.isError ? (
        <ErrorPage
          title="The periods could not be loaded"
          error={members.error}
          onRetry={() => void members.refetch()}
          retrying={members.isFetching}
        />
      ) : (
        <TimeLevelsCard members={members.data?.members} />
      )}
    </PageContainer>
  );
}

type OpenDialog = { kind: 'rename' | 'delete'; trigger: HTMLButtonElement | null } | undefined;

function StandardDimension({ dimension }: { dimension: AttributeDimension }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [dialog, setDialog] = useState<OpenDialog>();
  const members = useAttributeMembers(dimension.id);
  const mainItems = useMemo(
    () => (members.data === undefined ? undefined : decodeMainItems(members.data)),
    [members.data],
  );
  const requested = searchParams.get('tab');
  const tab: Tab = isTab(requested) ? requested : 'attributes';
  const itemCount = mainItems?.items.length;
  const description = [
    plural(dimension.attributes.length, 'attribute'),
    ...(itemCount === undefined ? [] : [plural(itemCount, 'main item')]),
  ].join(' · ');

  function selectTab(next: string): void {
    setSearchParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (next === 'attributes') {
          params.delete('tab');
        } else {
          params.set('tab', next);
        }
        return params;
      },
      { replace: true },
    );
  }

  const membersBody = members.isError ? (
    <ErrorPage
      title="Main items could not be loaded"
      error={members.error}
      onRetry={() => void members.refetch()}
      retrying={members.isFetching}
    />
  ) : mainItems === undefined ? (
    <PageSkeleton label="Loading main items" shape="table" />
  ) : (
    <MainItemsCard dimension={dimension} mainItems={mainItems} />
  );

  return (
    <PageContainer width="wide">
      <PageHeader
        title={dimension.name}
        badges={<CodeBadge code={dimension.code} />}
        description={description}
        actions={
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
        }
      />
      <Tabs value={tab} onValueChange={selectTab} className="gap-6">
        <TabsList>
          <TabsTrigger value="attributes">Attributes</TabsTrigger>
          <TabsTrigger value="members">Members</TabsTrigger>
          <TabsTrigger value="import">Import</TabsTrigger>
        </TabsList>
        <TabsContent value="attributes">
          <AttributesCard dimension={dimension} mainItems={mainItems} />
        </TabsContent>
        <TabsContent value="members">{membersBody}</TabsContent>
        <TabsContent value="import">
          <ImportPanel
            type="items"
            dimensionCode={dimension.code}
            heading={`Import ${dimension.mainItem.name}s from CSV`}
            description={
              <>
                One row per {dimension.mainItem.name}: <span className="font-mono">code</span>,{' '}
                <span className="font-mono">name</span>, then one column per attribute code holding
                value codes. A value code must already be in the attribute&apos;s list: add it on
                its value page or import its value file first. A new attribute column is added with
                the blank value only, a blank cell is -, and nothing is deleted. If any row is
                invalid, nothing is imported.
              </>
            }
            columns={[
              'code',
              'name',
              ...[...dimension.attributes]
                .sort((a, b) => a.name.localeCompare(b.name))
                .map((attribute) => attribute.code),
            ].join(', ')}
            fileLabel="Main items CSV file"
            refreshKeys={[membersKey(dimension.id)]}
            {...(mainItems === undefined
              ? {}
              : {
                  sample: {
                    fileName: `${dimension.code.toLowerCase()}_items_sample.csv`,
                    csv: mainItemsSampleCsv(mainItems),
                  },
                })}
          />
        </TabsContent>
      </Tabs>
      {dialog?.kind === 'rename' ? (
        <RenameAttributeDimensionDialog
          dimension={dimension}
          open
          returnFocus={dialog.trigger}
          onOpenChange={(next) => setDialog(next ? dialog : undefined)}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteAttributeDimensionDialog
          dimension={dimension}
          itemCount={itemCount}
          open
          returnFocus={dialog.trigger}
          onOpenChange={(next) => setDialog(next ? dialog : undefined)}
          onDeleted={() => void navigate('/admin/dimensions')}
        />
      ) : null}
    </PageContainer>
  );
}
