import { createAggregatorRegistry, type AggregatorRegistry } from '@demandpro/aggregation';
import { isAttributeModelResponse, type UpdateMeasure } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { GripVerticalIcon, InfoIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { Controller, useForm, useWatch, type Control } from 'react-hook-form';
import { useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { CodeBadge } from '../components/code_badge';
import { ErrorPage } from '../components/error_page';
import { FormFooter } from '../components/form_footer';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { RowActions } from '../components/row_actions';
import { formatMeasureValue } from '../format/number_format';
import { MutationError } from './blocking_errors';
import { DeleteMeasureDialog } from './delete_dialogs';
import {
  CheckboxField,
  CheckboxOption,
  FormSection,
  SelectField,
  SwitchField,
  TextField,
} from './form_fields';
import {
  RULES,
  checkDraft,
  cubeDimensionIds,
  describeEvaluation,
  draftFromMeasure,
  emptyDraft,
  registryFromServer,
  timeDimensionOf,
  type MeasureContext,
  type MeasureDimension,
  type MeasureDraft,
} from './measure_rules';
import { MissingObject } from './missing_object';
import { useAdminMutation } from './use_admin_mutation';
import { useAdminModel } from './admin_model';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import { NativeSelect } from '@/components/ui/native_select';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio_group';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';

const AGGREGATORS_KEY = ['aggregators'] as const;
const PREVIEW_VALUES: Array<number | null> = [1234567.891, 42, 0.5, 0, -1234.5, null];

/** `/admin/measures/new` and `/admin/measures/:measureId`. */
export function MeasureFormPage() {
  const { measureId } = useParams();
  const endpoints = useEndpoints();
  const query = useAdminModel();
  // Custom aggregators are registered in code on the server; the form offers what it reports.
  const aggregators = useQuery({
    queryKey: AGGREGATORS_KEY,
    queryFn: ({ signal }) => endpoints.aggregators(signal),
  });
  if (query.isPending || aggregators.isPending) {
    return (
      <PageContainer width="narrow">
        <PageSkeleton label="Loading the measure" />
      </PageContainer>
    );
  }
  if (query.isError || aggregators.isError) {
    const failed = query.isError ? query : aggregators;
    return (
      <PageContainer width="narrow">
        <ErrorPage
          title="The measure could not be loaded"
          error={failed.error}
          onRetry={() => void failed.refetch()}
          retrying={failed.isFetching}
        />
      </PageContainer>
    );
  }
  const measure =
    measureId === undefined ? undefined : query.data.measures.find((m) => m.id === measureId);
  if (measureId !== undefined && measure === undefined) {
    return (
      <MissingObject
        title="Measure not found"
        backTo="/admin/measures"
        backLabel="Back to measures"
      />
    );
  }
  return (
    <MeasureForm
      key={measure?.id ?? 'new'}
      measureId={measureId}
      initial={
        measure === undefined
          ? emptyDraft(query.data.cubes[0]?.id ?? '')
          : draftFromMeasure(measure)
      }
      context={{
        cubes: query.data.cubes,
        dimensions: query.data.dimensions,
        measures: query.data.measures,
        editingId: measureId,
        registry: registryFromServer(aggregators.data),
        attributeFormat: isAttributeModelResponse(query.data),
      }}
    />
  );
}

function MeasureForm({
  measureId,
  initial,
  context,
}: {
  measureId: string | undefined;
  initial: MeasureDraft;
  context: MeasureContext;
}) {
  const endpoints = useEndpoints();
  const navigate = useNavigate();
  const id = useId();
  const [deleting, setDeleting] = useState<{ trigger: HTMLButtonElement | null }>();
  const form = useForm<MeasureDraft>({ defaultValues: initial });
  const draft = useWatch({ control: form.control }) as MeasureDraft;
  const registry: AggregatorRegistry = context.registry ?? createAggregatorRegistry();
  const { isDirty } = form.formState;
  const set = (patch: Partial<MeasureDraft>): void => {
    for (const key of Object.keys(patch) as Array<keyof MeasureDraft>) {
      form.setValue(key, patch[key] as never, { shouldDirty: true });
    }
  };
  const done = (): void => void navigate('/admin/measures');
  const attributeFormat = context.attributeFormat === true;
  /** On the attribute model the body has no editable levels (D28). */
  function saveAttributeMeasure(body: NonNullable<ReturnType<typeof checkDraft>['payload']>) {
    const { editableLevels: _levels, ...rest } = body;
    void _levels;
    return measureId === undefined
      ? endpoints.admin.createAttributeMeasure(rest)
      : endpoints.admin.updateAttributeMeasure(measureId, {
          ...rest,
          validation: Object.keys(rest.validation ?? {}).length === 0 ? null : rest.validation,
        });
  }

  const save = useAdminMutation(
    (body: NonNullable<ReturnType<typeof checkDraft>['payload']>) =>
      attributeFormat
        ? saveAttributeMeasure(body)
        : measureId === undefined
          ? endpoints.admin.createMeasure(body)
          : endpoints.admin.updateMeasure(measureId, {
              ...body,
              // Clearing a restriction must be said explicitly on update.
              editableLevels:
                Object.keys(body.editableLevels ?? {}).length === 0 ? null : body.editableLevels,
              validation: Object.keys(body.validation ?? {}).length === 0 ? null : body.validation,
            } as UpdateMeasure),
    { onSuccess: done },
  );

  const cube = context.cubes.find((candidate) => candidate.id === draft.cubeId);
  const time = timeDimensionOf(context.dimensions);
  const dimensionIds = cubeDimensionIds(cube, context.dimensions);
  const nameOf = (dimensionId: string): string =>
    context.dimensions.find((d) => d.id === dimensionId)?.name ?? dimensionId;
  const check = checkDraft(draft, context);
  const evaluation = describeEvaluation(draft, cube, context.dimensions, registry);
  const rules = [draft.defaultRule, ...draft.overrides.map((override) => override.rule)];
  const usesWeighted = rules.includes('weightedAverage');
  const usesCustom = rules.includes('custom');
  const customKeys = registry.customKeys();
  const weightChoices = context.measures.filter(
    (measure) => measure.cubeId === draft.cubeId && measure.id !== measureId,
  );
  const order = draft.order ?? dimensionIds;
  const freeDimensions = dimensionIds.filter(
    (dimensionId) => !draft.overrides.some((override) => override.dimensionId === dimensionId),
  );
  const previewFormat = {
    decimals: Number.isInteger(Number(draft.decimals))
      ? Math.min(6, Math.max(0, Number(draft.decimals)))
      : 0,
    thousandsSeparator: draft.thousandsSeparator,
    ...(draft.prefix === '' ? {} : { prefix: draft.prefix }),
    ...(draft.suffix === '' ? {} : { suffix: draft.suffix }),
    negativeStyle: draft.negativeStyle,
    nullDisplay: draft.nullDisplay,
  };
  const customAvailable = customKeys.length > 0;
  const ruleOptions = RULES.map((entry) => (
    <option
      key={entry.rule}
      value={entry.rule}
      disabled={entry.rule === 'custom' && !customAvailable}
    >
      {entry.label}
      {entry.rule === 'custom' && !customAvailable ? ' (none registered)' : ''}
    </option>
  ));

  function moveInOrder(index: number, to: number): void {
    if (to < 0 || to >= order.length || to === index) {
      return;
    }
    const next = [...order];
    const [moved] = next.splice(index, 1);
    next.splice(to, 0, moved as string);
    set({ order: next });
  }

  const submit = form.handleSubmit(() => {
    if (check.payload !== undefined) {
      save.mutate(check.payload);
    }
  });

  return (
    <PageContainer width="narrow">
      <PageHeader
        title={measureId === undefined ? 'New measure' : `Edit ${initial.name}`}
        {...(measureId === undefined ? {} : { badges: <CodeBadge code={initial.code} /> })}
        description={
          measureId === undefined
            ? 'Name the measure, say how it adds up and how it is shown.'
            : 'Changes apply to every worksheet that shows this measure.'
        }
        actions={
          measureId === undefined ? undefined : (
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
          )
        }
      />
      <form
        onSubmit={(event) => void submit(event)}
        noValidate
        aria-label="Measure definition"
        className="flex flex-col gap-6"
      >
        <MutationError error={save.error} />

        <FormSection title="General" description="The cube, the code imports use and the name.">
          <Controller
            name="cubeId"
            control={form.control}
            render={({ field }) => (
              <Field className="max-w-56">
                <FieldLabel htmlFor={`${id}-cube`}>Cube</FieldLabel>
                <NativeSelect
                  id={`${id}-cube`}
                  name={field.name}
                  ref={field.ref}
                  value={field.value}
                  disabled={measureId !== undefined}
                  onBlur={field.onBlur}
                  onChange={(event) =>
                    set({
                      cubeId: event.target.value,
                      overrides: [],
                      order: undefined,
                      weightMeasureId: '',
                      editableLevels: {},
                    })
                  }
                >
                  {context.cubes.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </option>
                  ))}
                </NativeSelect>
                {measureId === undefined ? null : (
                  <FieldDescription>
                    The cube of an existing measure cannot change.
                  </FieldDescription>
                )}
              </Field>
            )}
          />
          <TextField
            control={form.control}
            name="code"
            label="Measure code"
            description="A stable, unique code that import files refer to."
            width="max-w-sm"
          />
          <TextField control={form.control} name="name" label="Measure name" width="max-w-sm" />
        </FormSection>

        <FormSection
          title="Aggregation"
          description="How values add up across each dimension of the cube, and time."
        >
          <SelectField
            control={form.control}
            name="defaultRule"
            label="Default rule"
            description={RULES.find((entry) => entry.rule === draft.defaultRule)?.help}
            width="max-w-56"
          >
            {ruleOptions}
          </SelectField>
          {usesWeighted ? (
            <SelectField
              control={form.control}
              name="weightMeasureId"
              label="Weight measure"
              width="max-w-56"
            >
              <option value="">Choose a measure…</option>
              {weightChoices.map((measure) => (
                <option key={measure.id} value={measure.id}>
                  {measure.name}
                </option>
              ))}
            </SelectField>
          ) : null}
          {usesCustom ? (
            <SelectField
              control={form.control}
              name="customAggregator"
              label="Custom aggregator"
              width="max-w-56"
            >
              <option value="">Choose an aggregator…</option>
              {customKeys.map((key) => (
                <option key={key} value={key}>
                  {key}
                  {draft.editable && !registry.get('custom', key).homogeneous
                    ? ' (not homogeneous)'
                    : ''}
                </option>
              ))}
            </SelectField>
          ) : null}

          <FieldSet className="min-w-0 gap-3">
            <FieldLegend variant="label" className="mb-0">
              Per-dimension overrides
            </FieldLegend>
            {draft.overrides.length === 0 ? (
              <FieldDescription>No overrides: every dimension uses the default.</FieldDescription>
            ) : (
              <ItemGroup aria-label="Per-dimension overrides" className="gap-2">
                {draft.overrides.map((override, index) => (
                  <Item
                    key={override.dimensionId}
                    role="listitem"
                    variant="outline"
                    size="sm"
                    className="flex-nowrap"
                  >
                    <ItemContent className="min-w-0">
                      <ItemTitle className="w-full min-w-0">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="min-w-0 truncate">{nameOf(override.dimensionId)}</span>
                          </TooltipTrigger>
                          <TooltipContent>{nameOf(override.dimensionId)}</TooltipContent>
                        </Tooltip>
                      </ItemTitle>
                    </ItemContent>
                    <div className="w-40 shrink-0">
                      <SelectField
                        control={form.control}
                        name={`overrides.${index}.rule`}
                        label={`Rule for ${nameOf(override.dimensionId)}`}
                        hideLabel
                        size="sm"
                      >
                        {ruleOptions}
                      </SelectField>
                    </div>
                    <ItemActions>
                      <RowActions
                        name={`${nameOf(override.dimensionId)} override`}
                        actions={[
                          {
                            label: 'Remove override',
                            onSelect: () =>
                              set({ overrides: draft.overrides.filter((_, i) => i !== index) }),
                          },
                        ]}
                      />
                    </ItemActions>
                  </Item>
                ))}
              </ItemGroup>
            )}
            {freeDimensions.length > 0 ? (
              <Field className="max-w-56">
                <FieldLabel htmlFor={`${id}-add-override`}>Add an override for</FieldLabel>
                <NativeSelect
                  id={`${id}-add-override`}
                  value=""
                  onChange={(event) => {
                    if (event.target.value !== '') {
                      set({
                        overrides: [
                          ...draft.overrides,
                          { dimensionId: event.target.value, rule: draft.defaultRule },
                        ],
                      });
                    }
                  }}
                >
                  <option value="">Choose a dimension…</option>
                  {freeDimensions.map((dimensionId) => (
                    <option key={dimensionId} value={dimensionId}>
                      {nameOf(dimensionId)}
                    </option>
                  ))}
                </NativeSelect>
              </Field>
            ) : null}
            {time === undefined ? (
              <Alert role="note">
                <InfoIcon aria-hidden="true" />
                <AlertTitle>Time is not configured</AlertTitle>
                <AlertDescription>
                  <p>Time is not configured, so it cannot be overridden yet.</p>
                </AlertDescription>
              </Alert>
            ) : null}
          </FieldSet>

          {draft.overrides.length > 0 ? (
            <FieldSet className="min-w-0 gap-3">
              <FieldLegend variant="label" className="mb-0">
                Evaluation order
              </FieldLegend>
              <FieldDescription>
                Dimensions are reduced one at a time in this order. Drag a dimension or use its
                menu.
              </FieldDescription>
              <ItemGroup aria-label="Evaluation order" className="gap-2">
                {order.map((dimensionId, index) => (
                  <Item
                    key={dimensionId}
                    role="listitem"
                    variant="outline"
                    size="sm"
                    draggable
                    className="flex-nowrap"
                    onDragStart={(event) => event.dataTransfer.setData('text/plain', String(index))}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      moveInOrder(Number(event.dataTransfer.getData('text/plain')), index);
                    }}
                  >
                    <ItemMedia variant="icon" className="text-xs font-medium tabular-nums">
                      {index + 1}
                    </ItemMedia>
                    <ItemContent className="min-w-0">
                      <ItemTitle className="w-full min-w-0">
                        <span className="min-w-0 truncate">{nameOf(dimensionId)}</span>
                      </ItemTitle>
                    </ItemContent>
                    <ItemActions>
                      <GripVerticalIcon
                        aria-hidden="true"
                        className="size-4 text-muted-foreground"
                      />
                      <RowActions
                        name={nameOf(dimensionId)}
                        actions={[
                          {
                            label: 'Move up',
                            disabled: index === 0,
                            onSelect: () => moveInOrder(index, index - 1),
                          },
                          {
                            label: 'Move down',
                            disabled: index === order.length - 1,
                            onSelect: () => moveInOrder(index, index + 1),
                          },
                        ]}
                      />
                    </ItemActions>
                  </Item>
                ))}
              </ItemGroup>
              {draft.order === undefined ? null : (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  onClick={() => set({ order: undefined })}
                >
                  Reset to the default order
                </Button>
              )}
            </FieldSet>
          ) : null}
          {evaluation.length > 0 ? (
            <div className="flex flex-col gap-2 rounded-md bg-muted/50 p-4">
              <p className="text-sm font-medium">How this measure is evaluated</p>
              <ul
                aria-label="How this measure is evaluated"
                className="flex flex-col gap-1 text-sm text-muted-foreground"
              >
                {evaluation.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </div>
          ) : null}
        </FormSection>

        <FormSection
          title="Editing"
          description={
            attributeFormat
              ? 'Whether planners can change values. An editable measure is editable at every grouping.'
              : 'Whether planners can change values, and where.'
          }
        >
          <SwitchField
            control={form.control}
            name="editable"
            label="Planners can edit this measure"
          />
          {draft.editable ? (
            <>
              <Controller
                name="spreadFallback"
                control={form.control}
                render={({ field }) => (
                  <FieldSet className="min-w-0 gap-3">
                    <FieldLegend variant="label" className="mb-0">
                      Spread fallback when the existing values are all zero or empty
                    </FieldLegend>
                    <RadioGroup
                      value={field.value}
                      onValueChange={(value) => field.onChange(value)}
                    >
                      <Field orientation="horizontal">
                        <RadioGroupItem value="equal" id={`${id}-spread-equal`} />
                        <FieldLabel htmlFor={`${id}-spread-equal`} className="font-normal">
                          Spread equally
                        </FieldLabel>
                      </Field>
                      <Field orientation="horizontal">
                        <RadioGroupItem value="reject" id={`${id}-spread-reject`} />
                        <FieldLabel htmlFor={`${id}-spread-reject`} className="font-normal">
                          Reject the edit
                        </FieldLabel>
                      </Field>
                    </RadioGroup>
                  </FieldSet>
                )}
              />
              {attributeFormat ? null : (
                <EditableLevels
                  control={form.control}
                  dimensions={dimensionIds
                    .map((dimensionId) => context.dimensions.find((d) => d.id === dimensionId))
                    .filter((d): d is MeasureDimension => d !== undefined)}
                />
              )}
            </>
          ) : null}
        </FormSection>

        <FormSection
          title="Validation"
          description="Limits for values that planners enter. Leave empty for no limit."
        >
          <div className="grid gap-6 sm:grid-cols-2">
            <TextField
              control={form.control}
              name="min"
              label="Minimum"
              type="number"
              width="max-w-32"
              className="text-right"
            />
            <TextField
              control={form.control}
              name="max"
              label="Maximum"
              type="number"
              width="max-w-32"
              className="text-right"
            />
          </div>
          <CheckboxField control={form.control} name="integer" label="Whole numbers only" />
        </FormSection>

        <FormSection title="Number format" description="How values are shown on worksheets.">
          <div className="grid gap-6 sm:grid-cols-3">
            <TextField
              control={form.control}
              name="decimals"
              label="Decimals"
              type="number"
              min={0}
              max={6}
              width="max-w-32"
              className="text-right"
            />
            <TextField control={form.control} name="prefix" label="Prefix" width="max-w-32" />
            <TextField control={form.control} name="suffix" label="Suffix" width="max-w-32" />
          </div>
          <CheckboxField
            control={form.control}
            name="thousandsSeparator"
            label="Thousands separator"
          />
          <div className="grid gap-6 sm:grid-cols-2">
            <SelectField
              control={form.control}
              name="negativeStyle"
              label="Negative numbers"
              width="max-w-56"
            >
              <option value="minus">-1,234</option>
              <option value="parentheses">(1,234)</option>
            </SelectField>
            <TextField
              control={form.control}
              name="nullDisplay"
              label="Shown for an empty value"
              width="max-w-32"
            />
          </div>
          <div className="flex flex-col gap-2 rounded-md bg-muted/50 p-4">
            <p className="text-sm font-medium">Preview</p>
            <Table aria-label="Format preview">
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Stored</TableHead>
                  <TableHead scope="col" className="text-right">
                    Shown
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {PREVIEW_VALUES.map((value) => (
                  <TableRow key={String(value)}>
                    <TableCell className="tabular-nums">
                      {value === null ? 'empty' : value}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {formatMeasureValue(value, previewFormat)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </FormSection>

        {check.problems.length > 0 ? (
          <Alert role="alert" aria-label="Problems with this measure">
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
          submitLabel="Save measure"
          pending={save.isPending}
          submitDisabled={check.payload === undefined}
          dirty={isDirty}
          onCancel={done}
        />
      </form>
      {deleting === undefined || measureId === undefined ? null : (
        <DeleteMeasureDialog
          id={measureId}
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

function EditableLevels({
  control,
  dimensions,
}: {
  control: Control<MeasureDraft>;
  dimensions: readonly MeasureDimension[];
}) {
  return (
    <Controller
      name="editableLevels"
      control={control}
      render={({ field }) => {
        const value = field.value;
        return (
          <FieldSet className="min-w-0 gap-3">
            <FieldLegend variant="label" className="mb-0">
              Levels where editing is allowed (none ticked means every level)
            </FieldLegend>
            {dimensions.map((dimension) => (
              <FieldSet key={dimension.id} className="min-w-0 gap-2">
                <FieldLegend variant="label" className="mb-0 font-normal text-muted-foreground">
                  {dimension.name}
                </FieldLegend>
                {(dimension.levels ?? []).map((level) => (
                  <CheckboxOption
                    key={level.id}
                    label={level.name}
                    checked={value[dimension.id]?.includes(level.id) ?? false}
                    onCheckedChange={(checked) => {
                      const current = value[dimension.id] ?? [];
                      field.onChange({
                        ...value,
                        [dimension.id]: checked
                          ? [...current, level.id]
                          : current.filter((levelId) => levelId !== level.id),
                      });
                    }}
                  />
                ))}
              </FieldSet>
            ))}
          </FieldSet>
        );
      }}
    />
  );
}
