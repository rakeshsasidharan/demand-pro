import type { Dimension } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import {
  TIME_LEVEL_NAMES,
  checkWorksheetDraft,
  draftFromWorksheet,
  emptyWorksheetDraft,
  isNotDimensioned,
  planningDimensions,
  type Period,
  type WorksheetContext,
  type WorksheetDraft,
} from './worksheet_rules';
import { WORKSHEETS_KEY } from './worksheets_page';
import { Button } from '@/components/ui/button';
import { FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native_select';

/** `/admin/worksheets/new` and `/admin/worksheets/:worksheetId`. */
export function WorksheetFormPage() {
  const { worksheetId } = useParams();
  const endpoints = useEndpoints();
  const model = useQuery({ queryKey: MODEL_KEY, queryFn: ({ signal }) => endpoints.model(signal) });
  const worksheets = useQuery({
    queryKey: WORKSHEETS_KEY,
    queryFn: ({ signal }) => endpoints.worksheets(signal),
  });
  const timeId = model.data?.dimensions.find((dimension) => dimension.kind === 'time')?.id;
  const periods = useQuery({
    queryKey: ['members', timeId],
    queryFn: ({ signal }) => endpoints.members(timeId ?? '', signal),
    enabled: timeId !== undefined,
    select: (response): Period[] =>
      response.members.ids.flatMap((id, index) => {
        const levelIndex = response.members.levelIndex[index] ?? 0;
        const startDate = response.members.attributes?.startDate?.[index];
        const endDate = response.members.attributes?.endDate?.[index];
        return levelIndex >= 1 && typeof startDate === 'string' && typeof endDate === 'string'
          ? [{ id, name: response.members.names[index] ?? id, levelIndex, startDate, endDate }]
          : [];
      }),
  });
  const queries = [model, worksheets, ...(timeId === undefined ? [] : [periods])];
  if (queries.some((query) => query.isPending)) {
    return <PageSkeleton label="Loading the worksheet" />;
  }
  const failed = queries.find((query) => query.isError);
  if (failed !== undefined) {
    return (
      <ErrorPage
        title="The worksheet could not be loaded"
        error={failed.error}
        onRetry={() => queries.forEach((query) => void query.refetch())}
      />
    );
  }
  const existing =
    worksheetId === undefined
      ? undefined
      : worksheets.data?.find((candidate) => candidate.id === worksheetId);
  if (worksheetId !== undefined && existing === undefined) {
    return (
      <section>
        <h2>Worksheet not found</h2>
        <Link to="/admin/worksheets">Back to worksheets</Link>
      </section>
    );
  }
  return (
    <WorksheetForm
      key={existing?.id ?? 'new'}
      worksheetId={worksheetId}
      initial={existing === undefined ? emptyWorksheetDraft() : draftFromWorksheet(existing)}
      context={{
        dimensions: model.data?.dimensions ?? [],
        measures: model.data?.measures ?? [],
        periods: periods.data ?? [],
      }}
      cubes={model.data?.cubes ?? []}
    />
  );
}

function move<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
  const next = [...list];
  const other = index + by;
  if (other < 0 || other >= next.length) {
    return next;
  }
  [next[index], next[other]] = [next[other] as T, next[index] as T];
  return next;
}

function WorksheetForm({
  worksheetId,
  initial,
  context,
  cubes,
}: {
  worksheetId: string | undefined;
  initial: WorksheetDraft;
  context: WorksheetContext;
  cubes: ReadonlyArray<{ id: string; name: string; dimensionIds: string[] }>;
}) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [draft, setDraft] = useState(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const startLevel = context.periods.find(
    (period) => period.id === initial.startPeriodId,
  )?.levelIndex;
  const [horizonLevel, setHorizonLevel] = useState(startLevel ?? 3);
  const set = (patch: Partial<WorksheetDraft>): void => setDraft({ ...draft, ...patch });
  const done = (): void => void navigate('/admin/worksheets');
  const save = useAdminMutation(
    (body: NonNullable<ReturnType<typeof checkWorksheetDraft>['payload']>) =>
      worksheetId === undefined
        ? endpoints.admin.createWorksheet(body)
        : endpoints.admin.updateWorksheet(worksheetId, body),
    { onSuccess: done },
  );
  const remove = useAdminMutation(() => endpoints.admin.deleteWorksheet(worksheetId ?? ''), {
    onSuccess: done,
  });
  const check = checkWorksheetDraft(draft, context);
  const dimensions = planningDimensions(context.dimensions);
  const nameOf = (id: string): string => dimensions.find((d) => d.id === id)?.name ?? id;
  const dimensionById = (id: string): Dimension | undefined => dimensions.find((d) => d.id === id);
  const measureCubes = new Map(cubes.map((cube) => [cube.id, cube.name]));
  const levelPeriods = context.periods.filter((period) => period.levelIndex === horizonLevel);

  function toggleRow(id: string, on: boolean): void {
    if (on) {
      set({
        rowDimensionIds: [...draft.rowDimensionIds, id],
        slicerDimensionIds: draft.slicerDimensionIds.filter((other) => other !== id),
        rowDepths: { ...draft.rowDepths, [id]: draft.rowDepths[id] ?? 1 },
      });
    } else {
      const { [id]: _removed, ...rest } = draft.rowDepths;
      void _removed;
      set({
        rowDimensionIds: draft.rowDimensionIds.filter((other) => other !== id),
        rowDepths: rest,
      });
    }
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (check.payload !== undefined) {
      save.mutate(check.payload);
    }
  }

  return (
    <section aria-labelledby="worksheet-heading">
      <p>
        <Link to="/admin/worksheets">Worksheets</Link>
      </p>
      <h2 id="worksheet-heading">
        {worksheetId === undefined ? 'New worksheet' : `Edit ${initial.name}`}
      </h2>
      {worksheetId === undefined ? null : (
        <p>
          <Link to={`/worksheets/${encodeURIComponent(worksheetId)}`}>Open this worksheet</Link>
        </p>
      )}
      <form onSubmit={submit} className="form-stack" aria-label="Worksheet definition">
        <label>
          Worksheet name
          <Input value={draft.name} onChange={(event) => set({ name: event.target.value })} />
        </label>

        <FieldSet>
          <FieldLegend>Row dimensions (time is always the columns)</FieldLegend>
          {dimensions.map((dimension) => (
            <label key={dimension.id}>
              <input
                type="checkbox"
                checked={draft.rowDimensionIds.includes(dimension.id)}
                onChange={(event) => toggleRow(dimension.id, event.target.checked)}
              />
              {dimension.name}
            </label>
          ))}
          {draft.rowDimensionIds.length > 1 ? (
            <>
              <p>Nesting order, outermost first:</p>
              <ol aria-label="Row nesting order">
                {draft.rowDimensionIds.map((id, index) => (
                  <li key={id} className="row-inline">
                    {nameOf(id)}
                    <Button
                      variant="outline"
                      type="button"
                      disabled={index === 0}
                      onClick={() =>
                        set({ rowDimensionIds: move(draft.rowDimensionIds, index, -1) })
                      }
                    >
                      Move {nameOf(id)} up
                    </Button>
                    <Button
                      variant="outline"
                      type="button"
                      disabled={index === draft.rowDimensionIds.length - 1}
                      onClick={() =>
                        set({ rowDimensionIds: move(draft.rowDimensionIds, index, 1) })
                      }
                    >
                      Move {nameOf(id)} down
                    </Button>
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </FieldSet>

        <FieldSet>
          <FieldLegend>Slicers (dimensions chosen once for the whole sheet)</FieldLegend>
          {dimensions
            .filter((dimension) => !draft.rowDimensionIds.includes(dimension.id))
            .map((dimension) => (
              <label key={dimension.id}>
                <input
                  type="checkbox"
                  checked={draft.slicerDimensionIds.includes(dimension.id)}
                  onChange={(event) =>
                    set({
                      slicerDimensionIds: event.target.checked
                        ? [...draft.slicerDimensionIds, dimension.id]
                        : draft.slicerDimensionIds.filter((id) => id !== dimension.id),
                    })
                  }
                />
                {dimension.name}
              </label>
            ))}
        </FieldSet>

        <FieldSet>
          <FieldLegend>Measures</FieldLegend>
          {context.measures.map((measure) => {
            const notBy = draft.rowDimensionIds.filter((id) =>
              isNotDimensioned(measure, id, cubes),
            );
            return (
              <div key={measure.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={draft.measureIds.includes(measure.id)}
                    onChange={(event) =>
                      set({
                        measureIds: event.target.checked
                          ? [...draft.measureIds, measure.id]
                          : draft.measureIds.filter((id) => id !== measure.id),
                      })
                    }
                  />
                  {measure.name}{' '}
                  <span className="text-xs text-muted-foreground">
                    {measureCubes.get(measure.cubeId)}
                  </span>
                </label>
                {notBy.length > 0 && draft.measureIds.includes(measure.id) ? (
                  <p className="text-xs text-muted-foreground">
                    Not by {notBy.map(nameOf).join(', ')}: shown at its higher level under each row
                    {draft.hideNonDimensionedMeasures ? ', but hidden by the option below' : ''}.
                  </p>
                ) : null}
              </div>
            );
          })}
          <label>
            <input
              type="checkbox"
              checked={draft.hideNonDimensionedMeasures}
              onChange={(event) => set({ hideNonDimensionedMeasures: event.target.checked })}
            />
            Hide measures that are not defined over a row dimension
          </label>
        </FieldSet>

        <FieldSet>
          <FieldLegend>Horizon</FieldLegend>
          <label>
            Pick periods by
            <NativeSelect
              value={horizonLevel}
              onChange={(event) => {
                setHorizonLevel(Number(event.target.value));
                set({ startPeriodId: '', endPeriodId: '' });
              }}
            >
              {TIME_LEVEL_NAMES.map((name, index) => (
                <option key={name} value={index + 1}>
                  {name}
                </option>
              ))}
            </NativeSelect>
          </label>
          <PeriodSelect
            label="First period"
            value={draft.startPeriodId}
            periods={levelPeriods}
            onChange={(startPeriodId) => set({ startPeriodId })}
          />
          <PeriodSelect
            label="Last period"
            value={draft.endPeriodId}
            periods={levelPeriods}
            onChange={(endPeriodId) => set({ endPeriodId })}
          />
        </FieldSet>

        <FieldSet>
          <FieldLegend>Default depths</FieldLegend>
          {draft.rowDimensionIds.map((id) => (
            <label key={id}>
              {nameOf(id)} shows down to
              <NativeSelect
                value={draft.rowDepths[id] ?? 1}
                onChange={(event) =>
                  set({ rowDepths: { ...draft.rowDepths, [id]: Number(event.target.value) } })
                }
              >
                {(dimensionById(id)?.levels ?? []).map((level, index) => (
                  <option key={level.id} value={index + 1}>
                    {level.name}
                  </option>
                ))}
              </NativeSelect>
            </label>
          ))}
          <label>
            Time shows down to
            <NativeSelect
              value={draft.timeDepth}
              onChange={(event) => set({ timeDepth: Number(event.target.value) })}
            >
              {TIME_LEVEL_NAMES.map((name, index) => (
                <option key={name} value={index + 1}>
                  {name}
                </option>
              ))}
            </NativeSelect>
          </label>
        </FieldSet>

        {check.problems.length > 0 ? (
          <ul role="alert" aria-label="Problems with this worksheet">
            {check.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        ) : null}
        <MutationError error={save.error} />
        <Button type="submit" disabled={check.payload === undefined || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save worksheet'}
        </Button>
      </form>

      {worksheetId === undefined ? null : (
        <>
          <Button variant="destructive" type="button" onClick={() => setConfirmDelete(true)}>
            Delete worksheet
          </Button>
          {confirmDelete ? (
            <div
              role="alertdialog"
              aria-labelledby="delete-worksheet-heading"
              className="max-w-lg rounded-lg border-2 bg-card p-4 my-4 shadow-sm [&_button]:mr-2"
            >
              <h4 id="delete-worksheet-heading">Delete {initial.name}?</h4>
              <Button
                type="button"
                disabled={remove.isPending}
                onClick={() => remove.mutate(undefined)}
              >
                Confirm delete worksheet
              </Button>
              <Button variant="outline" type="button" onClick={() => setConfirmDelete(false)}>
                Cancel
              </Button>
              <MutationError error={remove.error} />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function PeriodSelect({
  label,
  value,
  periods,
  onChange,
}: {
  label: string;
  value: string;
  periods: readonly Period[];
  onChange: (id: string) => void;
}) {
  return (
    <label>
      {label}
      <NativeSelect value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Choose a period…</option>
        {periods.map((period) => (
          <option key={period.id} value={period.id}>
            {period.name} ({period.startDate} to {period.endDate})
          </option>
        ))}
      </NativeSelect>
    </label>
  );
}
