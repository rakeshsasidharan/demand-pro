import type { WorksheetRow } from '@demandpro/domain';
import { ExternalLinkIcon, InfoIcon } from 'lucide-react';
import { useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { Link, useNavigate } from 'react-router';
import { useEndpoints } from '../api/api_context';
import {
  availableRowOptions,
  checkAttributeWorksheetDraft,
  isNotByDimension,
  rowDimensionOrder,
  rowOptionsById,
  withRows,
  type AttributeWorksheetContext,
  type AttributeWorksheetDraft,
} from '../admin/attribute_worksheet_rules';
import { MutationError } from '../admin/blocking_errors';
import { DeleteWorksheetDialog } from '../admin/delete_dialogs';
import {
  CheckboxField,
  CheckboxOption,
  FormSection,
  SelectField,
  TextField,
} from '../admin/form_fields';
import { useAdminMutation } from '../admin/use_admin_mutation';
import { TIME_LEVEL_NAMES } from '../admin/worksheet_rules';
import { FormFooter } from './form_footer';
import { PageContainer } from './page_container';
import { PageHeader } from './page_header';
import { RowActions } from './row_actions';
import { WorksheetRowsCard } from './worksheet_rows_card';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FieldDescription, FieldLegend, FieldSet } from '@/components/ui/field';

/** What the form edits: the draft and the level the horizon pickers list (1 = Year). */
interface FormValues extends AttributeWorksheetDraft {
  horizonLevel: number;
}

export interface AttributeWorksheetFormProps {
  /** Undefined for a new worksheet. */
  readonly worksheetId: string | undefined;
  readonly initial: AttributeWorksheetDraft;
  readonly context: AttributeWorksheetContext;
}

const openPath = (id: string): string => `/worksheets/${encodeURIComponent(id)}`;

/**
 * The worksheet form on the attribute model (UI spec §10.10, tech spec D28): `Card`s General,
 * Measures, Rows, Horizon and Default view, with a sticky `FormFooter`. Rows are row attributes in
 * nesting order; there are no slicers, so a dimension that is not on the rows totals over all of
 * its main items.
 */
export function AttributeWorksheetForm({
  worksheetId,
  initial,
  context,
}: AttributeWorksheetFormProps) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState<{ trigger: HTMLButtonElement | null }>();
  const startLevel = context.periods.find(
    (period) => period.id === initial.startPeriodId,
  )?.levelIndex;
  const form = useForm<FormValues>({
    defaultValues: { ...initial, horizonLevel: startLevel ?? 3 },
  });
  const values = useWatch({ control: form.control }) as FormValues;
  const { horizonLevel, ...draft } = values;
  const { isDirty } = form.formState;
  const set = (patch: Partial<FormValues>): void => {
    for (const key of Object.keys(patch) as Array<keyof FormValues>) {
      form.setValue(key, patch[key] as never, { shouldDirty: true });
    }
  };
  const done = (): void => void navigate('/admin/worksheets');
  const save = useAdminMutation(
    (body: NonNullable<ReturnType<typeof checkAttributeWorksheetDraft>['payload']>) =>
      worksheetId === undefined
        ? endpoints.admin.createAttributeWorksheet(body)
        : endpoints.admin.updateAttributeWorksheet(worksheetId, body),
    { onSuccess: done },
  );
  const check = checkAttributeWorksheetDraft(draft, context);
  const options = rowOptionsById(context.dimensions);
  const available = availableRowOptions(draft, context);
  const rowDimensions = rowDimensionOrder(draft.rows);
  const dimensionName = (id: string): string =>
    context.dimensions.find((dimension) => dimension.id === id)?.name ?? id;
  const cubeNames = new Map(context.cubes.map((cube) => [cube.id, cube.name]));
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

  function changeRows(rows: WorksheetRow[]): void {
    set(withRows(draft, rows));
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
            ? 'Choose the measures, how rows group and for which periods.'
            : 'Changes apply to everyone who opens this worksheet.'
        }
        actions={
          worksheetId === undefined ? undefined : (
            <>
              <Button asChild variant="outline">
                <Link to={openPath(worksheetId)}>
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
          title="Measures"
          description="The measures the worksheet shows, in this order. They may come from several cubes."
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
                  const notBy = rowDimensions.filter((id) =>
                    isNotByDimension(measure, id, context.cubes),
                  );
                  const chosen = field.value.includes(measure.id);
                  return (
                    <CheckboxOption
                      key={measure.id}
                      label={measure.name}
                      description={
                        <>
                          <span className="block">{cubeNames.get(measure.cubeId)}</span>
                          {notBy.length > 0 && chosen ? (
                            <span className="block">
                              Not by {notBy.map(dimensionName).join(', ')}: each row shows its total
                              over {notBy.length === 1 ? 'that dimension' : 'those dimensions'}
                              {draft.hideNonDimensionedMeasures
                                ? ', but it is hidden by the option below'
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

        <WorksheetRowsCard
          rows={draft.rows}
          options={options}
          available={available}
          hasMeasures={draft.measureIds.length > 0}
          onChange={changeRows}
        />

        <FormSection title="Horizon" description="The first and last period the worksheet shows.">
          {context.periods.length === 0 ? (
            <Alert role="note">
              <InfoIcon aria-hidden="true" />
              <AlertTitle>No periods yet</AlertTitle>
              <AlertDescription>
                <p>
                  Periods come from the calendar under <Link to="/admin/time">Time</Link>.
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
          description="How far rows and time are expanded when someone opens the worksheet."
        >
          <SelectField
            control={form.control}
            name="rowDepth"
            label="Rows show down to"
            numeric
            width="max-w-56"
          >
            <option value={0}>All</option>
            {draft.rows.map((row, index) => (
              <option key={row.attributeId} value={index + 1}>
                {options.get(row.attributeId)?.name ?? row.attributeId}
              </option>
            ))}
          </SelectField>
          {draft.rows.length === 0 ? (
            <FieldDescription>Add row attributes to choose how far rows expand.</FieldDescription>
          ) : null}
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
