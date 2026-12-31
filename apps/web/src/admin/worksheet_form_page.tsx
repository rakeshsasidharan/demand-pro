import { isAttributeModelResponse } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { ExternalLinkIcon, InfoIcon } from 'lucide-react';
import { useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { Link, useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { FormFooter } from '../components/form_footer';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions } from '../components/row_actions';
import { MutationError } from './blocking_errors';
import { DeleteWorksheetDialog } from './delete_dialogs';
import { CheckboxField, CheckboxOption, FormSection, SelectField, TextField } from './form_fields';
import { MissingObject } from './missing_object';
import { useAdminMutation } from './use_admin_mutation';
import { AttributeWorksheetForm } from '../components/attribute_worksheet_form';
import {
  draftFromAttributeWorksheet,
  emptyAttributeWorksheetDraft,
} from './attribute_worksheet_rules';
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
import { worksheetPath } from './worksheets_page';
import { useAdminModel, useAdminWorksheets } from './admin_model';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FieldDescription, FieldLegend, FieldSet } from '@/components/ui/field';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';

/** What the form edits: the worksheet draft and the level the horizon pickers list. */
interface WorksheetFormValues extends WorksheetDraft {
  /** Which time level the first and last period are picked at (1 = Year). */
  horizonLevel: number;
}

/** `/admin/worksheets/new` and `/admin/worksheets/:worksheetId`. */
export function WorksheetFormPage() {
  const { worksheetId } = useParams();
  const endpoints = useEndpoints();
  const model = useAdminModel();
  const worksheets = useAdminWorksheets();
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
    return (
      <PageContainer width="narrow">
        <PageSkeleton label="Loading the worksheet" />
      </PageContainer>
    );
  }
  const failed = queries.find((query) => query.isError);
  if (failed !== undefined) {
    return (
      <PageContainer width="narrow">
        <ErrorPage
          title="The worksheet could not be loaded"
          error={failed.error}
          onRetry={() => queries.forEach((query) => void query.refetch())}
        />
      </PageContainer>
    );
  }
  const found =
    worksheetId === undefined
      ? undefined
      : worksheets.data?.find((candidate) => candidate.id === worksheetId);
  if (worksheetId !== undefined && found === undefined) {
    return (
      <MissingObject
        title="Worksheet not found"
        backTo="/admin/worksheets"
        backLabel="Back to worksheets"
      />
    );
  }
  const data = model.data;
  if (data !== undefined && isAttributeModelResponse(data)) {
    const existing = found !== undefined && 'rows' in found ? found : undefined;
    return (
      <AttributeWorksheetForm
        key={existing?.id ?? 'new'}
        worksheetId={worksheetId}
        initial={
          existing === undefined
            ? emptyAttributeWorksheetDraft()
            : draftFromAttributeWorksheet(existing)
        }
        context={{
          dimensions: data.dimensions,
          cubes: data.cubes,
          measures: data.measures,
          periods: periods.data ?? [],
        }}
      />
    );
  }
  const existing = found !== undefined && 'rowDimensionIds' in found ? found : undefined;
  return (
    <WorksheetForm
      key={existing?.id ?? 'new'}
      worksheetId={worksheetId}
      initial={existing === undefined ? emptyWorksheetDraft() : draftFromWorksheet(existing)}
      context={{
        dimensions: data?.dimensions ?? [],
        measures: data?.measures ?? [],
        periods: periods.data ?? [],
      }}
      cubes={data?.cubes ?? []}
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
  const [deleting, setDeleting] = useState<{ trigger: HTMLButtonElement | null }>();
  const startLevel = context.periods.find(
    (period) => period.id === initial.startPeriodId,
  )?.levelIndex;
  const form = useForm<WorksheetFormValues>({
    defaultValues: { ...initial, horizonLevel: startLevel ?? 3 },
  });
  const values = useWatch({ control: form.control }) as WorksheetFormValues;
  const { horizonLevel, ...draft } = values;
  const { isDirty } = form.formState;
  const set = (patch: Partial<WorksheetFormValues>): void => {
    for (const key of Object.keys(patch) as Array<keyof WorksheetFormValues>) {
      form.setValue(key, patch[key] as never, { shouldDirty: true });
    }
  };
  const done = (): void => void navigate('/admin/worksheets');
  const save = useAdminMutation(
    (body: NonNullable<ReturnType<typeof checkWorksheetDraft>['payload']>) =>
      worksheetId === undefined
        ? endpoints.admin.createWorksheet(body)
        : endpoints.admin.updateWorksheet(worksheetId, body),
    { onSuccess: done },
  );
  const check = checkWorksheetDraft(draft, context);
  const dimensions = planningDimensions(context.dimensions);
  const nameOf = (id: string): string => dimensions.find((d) => d.id === id)?.name ?? id;
  const measureCubes = new Map(cubes.map((cube) => [cube.id, cube.name]));
  const levelPeriods = context.periods.filter((period) => period.levelIndex === horizonLevel);
  const timeLevels = TIME_LEVEL_NAMES.map((name, index) => (
    <option key={name} value={index + 1}>
      {name}
    </option>
  ));
  const periodOptions = (
    <>
      <option value="">Choose a period…</option>
      {levelPeriods.map((period) => (
        <option key={period.id} value={period.id}>
          {period.name} ({period.startDate} to {period.endDate})
        </option>
      ))}
    </>
  );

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

  const submit = form.handleSubmit(() => {
    if (check.payload !== undefined) {
      save.mutate(check.payload);
    }
  });

  return (
    <PageContainer width="narrow">
      <PageHeader
        title={worksheetId === undefined ? 'New worksheet' : `Edit ${initial.name}`}
        description={
          worksheetId === undefined
            ? 'Choose what the worksheet shows and for which periods.'
            : 'Changes apply to everyone who opens this worksheet.'
        }
        actions={
          worksheetId === undefined ? undefined : (
            <>
              <Button asChild variant="outline">
                <Link to={worksheetPath({ id: worksheetId })}>
                  <ExternalLinkIcon aria-hidden="true" />
                  Open this worksheet
                </Link>
              </Button>
              <RowActions
                name={initial.name}
                actions={[
                  {
                    label: 'Delete',
                    destructive: true,
                    onSelect: (trigger) => setDeleting({ trigger }),
                  },
                ]}
              />
            </>
          )
        }
      />
      <form
        onSubmit={(event) => void submit(event)}
        noValidate
        aria-label="Worksheet definition"
        className="flex flex-col gap-6"
      >
        <MutationError error={save.error} />

        <FormSection title="General" description="The name planners see in the worksheet list.">
          <TextField control={form.control} name="name" label="Worksheet name" width="max-w-sm" />
        </FormSection>

        <FormSection
          title="Rows and slicers"
          description="Rows nest the dimensions down the sheet. A slicer fixes a dimension for the whole sheet."
        >
          <Controller
            name="rowDimensionIds"
            control={form.control}
            render={({ field }) => (
              <FieldSet className="min-w-0 gap-3">
                <FieldLegend variant="label" className="mb-0">
                  Row dimensions (time is always the columns)
                </FieldLegend>
                {dimensions.map((dimension) => (
                  <CheckboxOption
                    key={dimension.id}
                    label={dimension.name}
                    checked={field.value.includes(dimension.id)}
                    onCheckedChange={(checked) => toggleRow(dimension.id, checked)}
                  />
                ))}
              </FieldSet>
            )}
          />
          {draft.rowDimensionIds.length > 1 ? (
            <FieldSet className="min-w-0 gap-3">
              <FieldLegend variant="label" className="mb-0">
                Nesting order, outermost first
              </FieldLegend>
              <ItemGroup aria-label="Row nesting order" className="gap-2">
                {draft.rowDimensionIds.map((id, index) => (
                  <Item
                    key={id}
                    role="listitem"
                    variant="outline"
                    size="sm"
                    className="flex-nowrap"
                  >
                    <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                      {index + 1}
                    </ItemMedia>
                    <ItemContent className="min-w-0">
                      <ItemTitle className="w-full min-w-0">
                        <span className="min-w-0 truncate">{nameOf(id)}</span>
                      </ItemTitle>
                    </ItemContent>
                    <ItemActions>
                      <RowActions
                        name={nameOf(id)}
                        actions={[
                          {
                            label: 'Move up',
                            disabled: index === 0,
                            onSelect: () =>
                              set({ rowDimensionIds: move(draft.rowDimensionIds, index, -1) }),
                          },
                          {
                            label: 'Move down',
                            disabled: index === draft.rowDimensionIds.length - 1,
                            onSelect: () =>
                              set({ rowDimensionIds: move(draft.rowDimensionIds, index, 1) }),
                          },
                        ]}
                      />
                    </ItemActions>
                  </Item>
                ))}
              </ItemGroup>
            </FieldSet>
          ) : null}
          <Controller
            name="slicerDimensionIds"
            control={form.control}
            render={({ field }) => (
              <FieldSet className="min-w-0 gap-3">
                <FieldLegend variant="label" className="mb-0">
                  Slicers (dimensions chosen once for the whole sheet)
                </FieldLegend>
                {dimensions.every((dimension) => draft.rowDimensionIds.includes(dimension.id)) ? (
                  <FieldDescription>Every dimension is already a row.</FieldDescription>
                ) : null}
                {dimensions
                  .filter((dimension) => !draft.rowDimensionIds.includes(dimension.id))
                  .map((dimension) => (
                    <CheckboxOption
                      key={dimension.id}
                      label={dimension.name}
                      checked={field.value.includes(dimension.id)}
                      onCheckedChange={(checked) =>
                        field.onChange(
                          checked
                            ? [...field.value, dimension.id]
                            : field.value.filter((id) => id !== dimension.id),
                        )
                      }
                    />
                  ))}
              </FieldSet>
            )}
          />
        </FormSection>

        <FormSection
          title="Measures"
          description="The measures the worksheet shows, in this order."
        >
          <Controller
            name="measureIds"
            control={form.control}
            render={({ field }) => (
              <FieldSet className="min-w-0 gap-3">
                <FieldLegend variant="label" className="sr-only">
                  Measures to show
                </FieldLegend>
                {context.measures.map((measure) => {
                  const notBy = draft.rowDimensionIds.filter((id) =>
                    isNotDimensioned(measure, id, cubes),
                  );
                  const chosen = field.value.includes(measure.id);
                  return (
                    <CheckboxOption
                      key={measure.id}
                      label={measure.name}
                      description={
                        <>
                          <span className="block">{measureCubes.get(measure.cubeId)}</span>
                          {notBy.length > 0 && chosen ? (
                            <span className="block">
                              Not by {notBy.map(nameOf).join(', ')}: shown at its higher level under
                              each row
                              {draft.hideNonDimensionedMeasures
                                ? ', but hidden by the option below'
                                : ''}
                              .
                            </span>
                          ) : null}
                        </>
                      }
                      checked={chosen}
                      onCheckedChange={(checked) =>
                        field.onChange(
                          checked
                            ? [...field.value, measure.id]
                            : field.value.filter((id) => id !== measure.id),
                        )
                      }
                    />
                  );
                })}
              </FieldSet>
            )}
          />
          <CheckboxField
            control={form.control}
            name="hideNonDimensionedMeasures"
            label="Hide measures that are not defined over a row dimension"
          />
        </FormSection>

        <FormSection title="Horizon" description="The first and last period the worksheet shows.">
          {context.periods.length === 0 ? (
            <Alert role="note">
              <InfoIcon aria-hidden="true" />
              <AlertTitle>Time is not configured</AlertTitle>
              <AlertDescription>
                <p>
                  Periods exist once time is configured under <Link to="/admin/time">Time</Link>.
                </p>
              </AlertDescription>
            </Alert>
          ) : null}
          <SelectField
            control={form.control}
            name="horizonLevel"
            label="Pick periods by"
            numeric
            width="max-w-56"
            onValueChange={() => set({ startPeriodId: '', endPeriodId: '' })}
          >
            {timeLevels}
          </SelectField>
          <SelectField
            control={form.control}
            name="startPeriodId"
            label="First period"
            width="max-w-80"
          >
            {periodOptions}
          </SelectField>
          <SelectField
            control={form.control}
            name="endPeriodId"
            label="Last period"
            width="max-w-80"
          >
            {periodOptions}
          </SelectField>
        </FormSection>

        <FormSection
          title="Default view"
          description="How far each axis is expanded when someone opens the worksheet."
        >
          {draft.rowDimensionIds.length === 0 ? (
            <FieldDescription>Choose row dimensions to set their default depth.</FieldDescription>
          ) : null}
          {draft.rowDimensionIds.map((id) => (
            <SelectField
              key={id}
              control={form.control}
              name={`rowDepths.${id}`}
              label={`${nameOf(id)} shows down to`}
              numeric
              fallback={1}
              width="max-w-56"
            >
              {(dimensions.find((dimension) => dimension.id === id)?.levels ?? []).map(
                (level, index) => (
                  <option key={level.id} value={index + 1}>
                    {level.name}
                  </option>
                ),
              )}
            </SelectField>
          ))}
          <SelectField
            control={form.control}
            name="timeDepth"
            label="Time shows down to"
            numeric
            width="max-w-56"
          >
            {timeLevels}
          </SelectField>
        </FormSection>

        {check.problems.length > 0 ? (
          <Alert role="alert" aria-label="Problems with this worksheet">
            <InfoIcon aria-hidden="true" />
            <AlertTitle>Fix these before saving</AlertTitle>
            <AlertDescription>
              <ul className="list-disc pl-4">
                {check.problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}
        <FormFooter
          variant="sticky"
          submitLabel="Save worksheet"
          pending={save.isPending}
          submitDisabled={check.payload === undefined}
          dirty={isDirty}
          onCancel={done}
        />
      </form>
      {deleting === undefined || worksheetId === undefined ? null : (
        <DeleteWorksheetDialog
          id={worksheetId}
          name={initial.name}
          open
          returnFocus={deleting.trigger}
          onOpenChange={(next) => setDeleting(next ? deleting : undefined)}
          onDeleted={done}
        />
      )}
    </PageContainer>
  );
}
