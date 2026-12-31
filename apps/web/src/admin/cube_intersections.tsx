import {
  decodeIntersections,
  MAX_GENERATED_INTERSECTIONS,
  type IntersectionsResponse,
  type MembersResponse,
  type ReadCube,
} from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import type { UseQueryResult } from '@tanstack/react-query';
import { CircleAlertIcon, CircleCheckIcon, PlusIcon, TableIcon } from 'lucide-react';
import { useMemo, useState, type FormEvent, type MouseEvent } from 'react';
import { toast } from 'sonner';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { returnFocusTo } from './dimension_dialogs';
import { previewGeneration } from './generation';
import { buildMemberTree, type MemberTree } from './member_tree';
import { MemberPicker } from './member_picker';
import { useAdminMutation } from './use_admin_mutation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FieldDescription } from '@/components/ui/field';

const format = (value: number): string => value.toLocaleString('en-US');

/** The members of one cube dimension: the tree the picker shows and the index the table reads. */
export interface DimensionMembers {
  readonly tree: MemberTree;
  readonly index: DimensionIndex;
}

/** Built once per members response by React Query, so it is not rebuilt on each render. */
export function selectMembers(response: MembersResponse): DimensionMembers {
  return { tree: buildMemberTree(response.members), index: buildDimensionIndex(response.members) };
}

/** The members of all of a cube's dimensions, or why they are not there yet. */
export interface MembersState {
  /** In cube order; undefined until every dimension has loaded. */
  readonly data: readonly DimensionMembers[] | undefined;
  readonly failed: boolean;
  readonly error: unknown;
  readonly refetch: () => void;
}

/**
 * `combine` for the members queries: one stable object, which only changes when a query does, so
 * the table that is built from it is not rebuilt on every render.
 */
export function combineMembers(results: UseQueryResult<DimensionMembers>[]): MembersState {
  const failed = results.find((result) => result.isError);
  const data = results.map((result) => result.data);
  return {
    data: data.every((entry) => entry !== undefined) ? (data as DimensionMembers[]) : undefined,
    failed: failed !== undefined,
    error: failed?.error,
    refetch: () => results.forEach((result) => void result.refetch()),
  };
}

/** At most this many intersections are listed; the count always covers all of them. */
export const INTERSECTION_ROW_LIMIT = 200;

interface IntersectionRow {
  readonly id: string;
  /** The member of each cube dimension, in cube order. */
  readonly members: readonly string[];
}

/** The first `INTERSECTION_ROW_LIMIT` intersections, with the name of each member. */
export function intersectionRows(
  response: IntersectionsResponse,
  members: readonly DimensionMembers[],
): IntersectionRow[] {
  const positions = decodeIntersections(response.intersections);
  const stride = response.intersections.stride;
  const count = Math.min(response.intersections.count, INTERSECTION_ROW_LIMIT);
  return Array.from({ length: count }, (_row, row) => ({
    id: String(row),
    members: members.map(({ index }, column) => {
      const leaf = positions[row * stride + column];
      const member = leaf === undefined ? undefined : index.leafMembers[leaf];
      return member === undefined ? '' : (index.names[member] ?? '');
    }),
  }));
}

export interface IntersectionsCardProps {
  readonly cube: ReadCube;
  readonly dimensionNames: ReadonlyMap<string, string>;
  readonly count: UseQueryResult<IntersectionsResponse>;
  readonly members: MembersState;
  /**
   * Turns the picked members into the request's lists, one per cube dimension. On the attribute
   * model the All member is replaced by every main item; by default the picks are sent as they are.
   */
  readonly toRequest?: (selections: string[][]) => string[][];
}

type Step = 'closed' | 'select' | 'confirm';

/**
 * The Intersections card (UI spec §10.10): the count, a `DataTable` of the first intersections
 * and "Add intersections", which opens the member pickers in a `Dialog`. Reviewing the selection
 * asks for confirmation in a `ConfirmDialog`; the picker dialog is hidden meanwhile, so dialogs
 * never stack.
 */
export function IntersectionsCard({
  cube,
  dimensionNames,
  count,
  members,
  toRequest = (selections) => selections,
}: IntersectionsCardProps) {
  const endpoints = useEndpoints();
  const [step, setStep] = useState<Step>('closed');
  const [selections, setSelections] = useState<string[][]>(() => cube.dimensionIds.map(() => []));
  // The button that opened the dialog, which gets focus back when it closes.
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const open = (event: MouseEvent<HTMLElement>): void => {
    setOpener(event.currentTarget);
    setStep('select');
  };
  const generate = useAdminMutation(
    (body: string[][]) => endpoints.admin.generateIntersections(cube.id, { selections: body }),
    {
      onSuccess: () => {
        setStep('closed');
        toast.success('Intersections added');
      },
    },
  );
  const loaded = members.data;
  const membersReady = loaded !== undefined;
  const rows = useMemo(
    () =>
      count.data === undefined || loaded === undefined ? [] : intersectionRows(count.data, loaded),
    [count.data, loaded],
  );
  const total = count.data?.intersections.count;

  const preview = previewGeneration(
    (loaded ?? []).map((entry) => entry.tree),
    selections,
  );
  const empty = selections.some((selection) => selection.length === 0);
  const blocked = empty || preview.tooMany || preview.combinations === 0;
  const result = generate.data as
    { data: { combinations: number; created: number; alreadyExisting: number } } | undefined;

  function review(event: FormEvent): void {
    event.preventDefault();
    if (!blocked) {
      generate.reset();
      setStep('confirm');
    }
  }

  const firstDimension = cube.dimensionIds[0] ?? '';
  const columns: DataTableColumn<IntersectionRow>[] = cube.dimensionIds.slice(1).map((id, i) => ({
    id: `dimension-${id}`,
    header: dimensionNames.get(id) ?? id,
    value: (row) => row.members[i + 1] ?? '',
    cell: (row) => <span className="block truncate">{row.members[i + 1]}</span>,
    className: 'max-w-40',
  }));

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Intersections
        </CardTitle>
        <CardDescription>
          {count.isPending ? (
            'Counting intersections…'
          ) : total === undefined ? (
            'The combinations that can hold values.'
          ) : (
            <>
              {format(total)} {total === 1 ? 'intersection' : 'intersections'}
              {total > INTERSECTION_ROW_LIMIT
                ? `. The first ${format(INTERSECTION_ROW_LIMIT)} are listed.`
                : null}
            </>
          )}
        </CardDescription>
        <CardAction>
          <Button type="button" variant="outline" size="sm" disabled={!membersReady} onClick={open}>
            <PlusIcon aria-hidden="true" />
            Add intersections
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {result === undefined ? null : (
          <Alert role="status">
            <CircleCheckIcon aria-hidden="true" />
            <AlertTitle>Intersections added</AlertTitle>
            <AlertDescription>
              Created {format(result.data.created)} intersections;{' '}
              {format(result.data.alreadyExisting)} already existed.
            </AlertDescription>
          </Alert>
        )}
        {count.isError ? (
          <ErrorPage
            title="The intersections could not be counted"
            error={count.error}
            onRetry={() => void count.refetch()}
            retrying={count.isFetching}
          />
        ) : members.failed ? (
          <ErrorPage
            title="Members could not be loaded"
            error={members.error}
            onRetry={members.refetch}
          />
        ) : count.isPending || !membersReady ? (
          <PageSkeleton label="Loading intersections" shape="table" />
        ) : (
          <DataTable
            label="Intersections"
            data={rows}
            getRowId={(row) => row.id}
            name={{
              header: dimensionNames.get(firstDimension) ?? firstDimension,
              value: (row) => row.members[0] ?? '',
            }}
            columns={columns}
            empty={{
              icon: <TableIcon aria-hidden="true" />,
              title: 'No intersections yet',
              description: 'Add intersections here, or import them from a CSV file below.',
              action: (
                <Button type="button" onClick={open}>
                  <PlusIcon aria-hidden="true" />
                  Add intersections
                </Button>
              ),
            }}
          />
        )}
      </CardContent>
      <Dialog open={step === 'select'} onOpenChange={(open) => setStep(open ? 'select' : 'closed')}>
        <DialogContent className="sm:max-w-2xl" onCloseAutoFocus={returnFocusTo(opener)}>
          <form onSubmit={review} noValidate className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Add intersections</DialogTitle>
              <DialogDescription>
                Choose members in every dimension. A member above the leaf level stands for all of
                its leaves, and every combination becomes an intersection. Existing intersections
                are kept.
              </DialogDescription>
            </DialogHeader>
            <div className="flex max-h-96 flex-col gap-6 overflow-y-auto px-1">
              {cube.dimensionIds.map((dimensionId, index) => (
                <MemberPicker
                  key={dimensionId}
                  label={dimensionNames.get(dimensionId) ?? dimensionId}
                  tree={loaded?.[index]?.tree ?? EMPTY_TREE}
                  selected={selections[index] ?? []}
                  onChange={(next) =>
                    setSelections(selections.map((chosen, i) => (i === index ? next : chosen)))
                  }
                />
              ))}
            </div>
            <FieldDescription role="status" aria-label="Combination count">
              {empty
                ? 'Select at least one member in every dimension.'
                : `${format(preview.combinations)} combinations (${preview.perDimension.map(format).join(' × ')} leaves).`}
            </FieldDescription>
            {preview.tooMany ? (
              <Alert variant="destructive">
                <CircleAlertIcon aria-hidden="true" />
                <AlertDescription>
                  This selection describes more than {format(MAX_GENERATED_INTERSECTIONS)}{' '}
                  combinations, the most one generation can create. Select fewer members, or
                  generate in several steps.
                </AlertDescription>
              </Alert>
            ) : null}
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button type="submit" disabled={blocked || generate.isPending}>
                Review and generate
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={step === 'confirm'}
        onOpenChange={(open) => {
          // Cancel and Esc go back to the pickers, with the selection kept.
          if (!open) {
            generate.reset();
            setStep('select');
          }
        }}
        title={`Create ${format(preview.combinations)} intersections?`}
        description="Combinations that already exist are kept and not duplicated."
        confirmLabel="Create intersections"
        destructive={false}
        pending={generate.isPending}
        returnFocus={opener}
        alert={<MutationError error={generate.error} />}
        onConfirm={() => generate.mutate(toRequest(selections))}
      />
    </Card>
  );
}

const EMPTY_TREE: MemberTree = { byId: new Map(), rootId: undefined };
