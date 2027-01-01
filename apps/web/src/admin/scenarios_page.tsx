import { isBaselineScenario, type ReadScenario } from '@demandpro/domain';
import { GitBranchIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { useEndpoints } from '../api/api_context';
import { CodeBadge } from '../components/code_badge';
import { ConfirmDialog } from '../components/confirm_dialog';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions, type RowAction } from '../components/row_actions';
import { MutationError } from './blocking_errors';
import { DeleteScenarioDialog } from './delete_dialogs';
import { CopyScenarioDialog, NewScenarioDialog, RenameScenarioDialog } from './scenario_dialogs';
import { useAdminMutation } from './use_admin_mutation';
import { useAdminModel } from './admin_model';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

type Open =
  | {
      kind: 'rename' | 'copy' | 'archive' | 'delete';
      scenario: ReadScenario;
      trigger: HTMLButtonElement | null;
    }
  | undefined;

const COLUMNS: readonly DataTableColumn<ReadScenario>[] = [
  {
    id: 'code',
    header: 'Code',
    value: (scenario) => scenario.code,
    cell: (scenario) => <CodeBadge code={scenario.code} />,
  },
  {
    id: 'status',
    header: 'Status',
    value: (scenario) => (scenario.status === 'archived' ? 'Archived' : 'Active'),
    cell: (scenario) => (
      <span className="flex items-center gap-2">
        {scenario.isDefault ? <Badge variant="secondary">Default</Badge> : null}
        <Badge variant="outline">{scenario.status === 'archived' ? 'Archived' : 'Active'}</Badge>
      </span>
    ),
  },
];

/**
 * `/admin/scenarios` (UI spec §10.10): every scenario in a `DataTable`. "New scenario", Rename and
 * Copy open a `Dialog`; archiving goes through `ConfirmDialog`.
 */
export function ScenariosPage() {
  const endpoints = useEndpoints();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<Open>();
  const query = useAdminModel();
  const update = useAdminMutation(
    (input: { id: string; body: { status?: 'active' | 'archived'; isDefault?: true } }) =>
      endpoints.admin.updateScenario(input.id, input.body),
  );
  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading scenarios" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="Scenarios could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }

  function actionsFor(scenario: ReadScenario): RowAction[] {
    const actions: RowAction[] = [
      {
        label: 'Rename',
        onSelect: (trigger) => {
          update.reset();
          setOpen({ kind: 'rename', scenario, trigger });
        },
      },
      {
        label: 'Copy',
        onSelect: (trigger) => {
          update.reset();
          setOpen({ kind: 'copy', scenario, trigger });
        },
      },
    ];
    if (scenario.status === 'active' && !scenario.isDefault) {
      actions.push({
        label: 'Make default',
        disabled: update.isPending,
        onSelect: () => {
          update.reset();
          update.mutate({ id: scenario.id, body: { isDefault: true } });
        },
      });
    }
    if (scenario.status === 'archived') {
      actions.push({
        label: 'Restore',
        disabled: update.isPending,
        onSelect: () => {
          update.reset();
          update.mutate({ id: scenario.id, body: { status: 'active' } });
        },
      });
    } else {
      actions.push({
        label: scenario.isDefault ? 'Archive (the default cannot be archived)' : 'Archive',
        destructive: true,
        disabled: scenario.isDefault,
        onSelect: (trigger) => {
          update.reset();
          setOpen({ kind: 'archive', scenario, trigger });
        },
      });
    }
    const protectedReason = scenario.isDefault
      ? 'the default'
      : isBaselineScenario(scenario)
        ? 'the baseline'
        : undefined;
    actions.push({
      label:
        protectedReason === undefined
          ? 'Delete'
          : `Delete (${protectedReason} scenario cannot be deleted)`,
      destructive: true,
      disabled: protectedReason !== undefined,
      onSelect: (trigger) => {
        update.reset();
        setOpen({ kind: 'delete', scenario, trigger });
      },
    });
    return actions;
  }

  const newScenario = (
    <Button onClick={() => setCreating(true)}>
      <PlusIcon aria-hidden="true" />
      New scenario
    </Button>
  );
  const close = (next: boolean): void => setOpen(next ? open : undefined);
  return (
    <PageContainer>
      <PageHeader
        title="Scenarios"
        description="Every value belongs to a scenario. A selector appears once two are active."
        actions={newScenario}
      />
      {open?.kind === 'archive' ? null : <MutationError error={update.error} />}
      <DataTable
        label="Scenarios"
        data={query.data.scenarios}
        getRowId={(scenario) => scenario.id}
        name={{ header: 'Name', value: (scenario) => scenario.name }}
        columns={COLUMNS}
        actions={(scenario) => <RowActions name={scenario.name} actions={actionsFor(scenario)} />}
        empty={{
          icon: <GitBranchIcon aria-hidden="true" />,
          title: 'No scenarios yet',
          description: 'Create a scenario to hold a set of values, such as a baseline plan.',
          action: newScenario,
        }}
      />
      <NewScenarioDialog open={creating} onOpenChange={setCreating} />
      {open?.kind === 'rename' ? (
        <RenameScenarioDialog
          scenario={open.scenario}
          open
          returnFocus={open.trigger}
          onOpenChange={close}
        />
      ) : null}
      {open?.kind === 'copy' ? (
        <CopyScenarioDialog
          source={open.scenario}
          open
          returnFocus={open.trigger}
          onOpenChange={close}
        />
      ) : null}
      {open?.kind === 'delete' ? (
        <DeleteScenarioDialog
          id={open.scenario.id}
          name={open.scenario.name}
          open
          returnFocus={open.trigger}
          onOpenChange={close}
        />
      ) : null}
      {open?.kind === 'archive' ? (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={`Archive scenario ${open.scenario.name}?`}
          description={`${open.scenario.name} is hidden from the scenario selector on worksheets. Its values are kept, and you can restore it at any time.`}
          confirmLabel="Archive scenario"
          destructive={false}
          returnFocus={open.trigger}
          pending={update.isPending}
          alert={<MutationError error={update.error} />}
          onConfirm={() =>
            update.mutate(
              { id: open.scenario.id, body: { status: 'archived' } },
              {
                onSuccess: () => {
                  setOpen(undefined);
                  toast.success(`Scenario ${open.scenario.name} archived`);
                },
              },
            )
          }
        />
      ) : null}
    </PageContainer>
  );
}
