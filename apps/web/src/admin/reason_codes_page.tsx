import type { OverrideReason } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { FlagIcon, PlusIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { ApiError } from '../api/api_error';
import { useEndpoints } from '../api/api_context';
import { CodeBadge } from '../components/code_badge';
import { ConfirmDialog } from '../components/confirm_dialog';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { ForbiddenState } from '../components/forbidden_state';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions, type RowAction } from '../components/row_actions';
import { MutationError } from './blocking_errors';
import { moveReason, nextSortOrder, sortedReasons } from './reason_codes';
import {
  NewReasonDialog,
  REASONS_KEY,
  RenameReasonDialog,
  useReasonMutation,
} from './reason_code_dialogs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

type Open =
  | { kind: 'rename' | 'deactivate'; reason: OverrideReason; trigger: HTMLButtonElement | null }
  | undefined;

const COLUMNS: readonly DataTableColumn<OverrideReason>[] = [
  {
    id: 'code',
    header: 'Code',
    value: (reason) => reason.code,
    cell: (reason) => <CodeBadge code={reason.code} />,
  },
  {
    id: 'status',
    header: 'Status',
    value: (reason) => (reason.active ? 'Active' : 'Inactive'),
    cell: (reason) => (
      <Badge variant={reason.active ? 'secondary' : 'outline'}>
        {reason.active ? 'Active' : 'Inactive'}
      </Badge>
    ),
  },
  {
    id: 'order',
    header: 'Order',
    value: (reason) => reason.sortOrder,
    align: 'end',
    sortable: true,
  },
];

/**
 * `/admin/reason-codes` (UI spec §10.10, #106): the reasons a planner can give for an override,
 * in a `DataTable`. "New reason code" and Rename open a `Dialog`; Move up and Move down change the
 * order the reason popover lists them in; a code is deactivated, never deleted, so the history of
 * edits keeps its reasons. Only administrators may open it: the route sits behind the admin guard
 * and the server answers 403 to anyone else.
 */
export function ReasonCodesPage() {
  const endpoints = useEndpoints();
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<Open>();
  const query = useQuery({
    queryKey: REASONS_KEY,
    queryFn: ({ signal }) => endpoints.admin.overrideReasons(signal),
  });
  const update = useReasonMutation((input: { id: string; body: Record<string, unknown> }) =>
    endpoints.admin.updateOverrideReason(input.id, input.body),
  );
  const reorder = useReasonMutation((changes: readonly { id: string; sortOrder: number }[]) =>
    Promise.all(
      changes.map((change) =>
        endpoints.admin.updateOverrideReason(change.id, { sortOrder: change.sortOrder }),
      ),
    ),
  );
  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading reason codes" shape="table" />
      </PageContainer>
    );
  }
  if (query.isError) {
    if (query.error instanceof ApiError && query.error.status === 403) {
      return (
        <PageContainer>
          <ForbiddenState
            title="Administrator access required"
            description="Only administrators can manage reason codes. Ask an administrator if you need a change."
          />
        </PageContainer>
      );
    }
    return (
      <PageContainer>
        <ErrorPage
          title="Reason codes could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }

  const reasons = sortedReasons(query.data);
  const busy = update.isPending || reorder.isPending;

  function actionsFor(reason: OverrideReason, index: number): RowAction[] {
    const actions: RowAction[] = [
      {
        label: 'Rename',
        onSelect: (trigger) => {
          update.reset();
          setOpen({ kind: 'rename', reason, trigger });
        },
      },
      {
        label: 'Move up',
        disabled: index === 0 || busy,
        onSelect: () => {
          reorder.reset();
          reorder.mutate(moveReason(reasons, index, 'up'));
        },
      },
      {
        label: 'Move down',
        disabled: index === reasons.length - 1 || busy,
        onSelect: () => {
          reorder.reset();
          reorder.mutate(moveReason(reasons, index, 'down'));
        },
      },
    ];
    if (reason.active) {
      actions.push({
        label: 'Deactivate',
        destructive: true,
        onSelect: (trigger) => {
          update.reset();
          setOpen({ kind: 'deactivate', reason, trigger });
        },
      });
    } else {
      actions.push({
        label: 'Activate',
        disabled: busy,
        onSelect: () => {
          update.reset();
          update.mutate(
            { id: reason.id, body: { active: true } },
            { onSuccess: () => toast.success(`Reason code ${reason.name} activated`) },
          );
        },
      });
    }
    return actions;
  }

  const newReason = (
    <Button onClick={() => setCreating(true)}>
      <PlusIcon aria-hidden="true" />
      New reason code
    </Button>
  );
  const close = (next: boolean): void => setOpen(next ? open : undefined);
  return (
    <PageContainer>
      <PageHeader
        title="Reason codes"
        description="The reasons a planner picks when an override needs one. Inactive codes stay in the history."
        actions={newReason}
      />
      {open?.kind === 'deactivate' ? null : <MutationError error={update.error ?? reorder.error} />}
      <DataTable
        label="Reason codes"
        data={reasons}
        getRowId={(reason) => reason.id}
        name={{ header: 'Name', value: (reason) => reason.name }}
        columns={COLUMNS}
        actions={(reason) => (
          <RowActions
            name={reason.name}
            actions={actionsFor(
              reason,
              reasons.findIndex((candidate) => candidate.id === reason.id),
            )}
          />
        )}
        empty={{
          icon: <FlagIcon aria-hidden="true" />,
          title: 'No reason codes yet',
          description: 'Add a reason code so planners can say why they changed a forecast.',
          action: newReason,
        }}
      />
      <NewReasonDialog
        open={creating}
        onOpenChange={setCreating}
        sortOrder={nextSortOrder(reasons)}
      />
      {open?.kind === 'rename' ? (
        <RenameReasonDialog
          reason={open.reason}
          open
          returnFocus={open.trigger}
          onOpenChange={close}
        />
      ) : null}
      {open?.kind === 'deactivate' ? (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={`Deactivate reason code ${open.reason.name}?`}
          description="It no longer appears in the reason list for new edits. Edits already made keep it in their history, and you can activate it again."
          confirmLabel="Deactivate reason code"
          destructive={false}
          returnFocus={open.trigger}
          pending={update.isPending}
          alert={<MutationError error={update.error} />}
          onConfirm={() =>
            update.mutate(
              { id: open.reason.id, body: { active: false } },
              {
                onSuccess: () => {
                  setOpen(undefined);
                  toast.success(`Reason code ${open.reason.name} deactivated`);
                },
              },
            )
          }
        />
      ) : null}
    </PageContainer>
  );
}
