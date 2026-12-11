import { createAggregatorRegistry } from '@demandpro/aggregation';
import type { AggregationRule, Dimension, UpdateMeasure } from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { formatMeasureValue } from '../format/number_format';
import { MutationError } from './blocking_errors';
import {
  RULES,
  checkDraft,
  cubeDimensionIds,
  describeEvaluation,
  draftFromMeasure,
  emptyDraft,
  timeDimensionOf,
  type MeasureContext,
  type MeasureDraft,
} from './measure_rules';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';

/** Rule choices come from this registry; the web app has no custom aggregators of its own. */
const REGISTRY = createAggregatorRegistry();
const PREVIEW_VALUES: Array<number | null> = [1234567.891, 42, 0.5, 0, -1234.5, null];

/** `/admin/measures/new` and `/admin/measures/:measureId`. */
export function MeasureFormPage() {
  const { measureId } = useParams();
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading the measure" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="The measure could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  const measure =
    measureId === undefined ? undefined : query.data.measures.find((m) => m.id === measureId);
  if (measureId !== undefined && measure === undefined) {
    return (
      <section>
        <h2>Measure not found</h2>
        <Link to="/admin/measures">Back to measures</Link>
      </section>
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
        registry: REGISTRY,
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
  const [draft, setDraft] = useState(initial);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const set = (patch: Partial<MeasureDraft>): void => setDraft({ ...draft, ...patch });
  const done = (): void => void navigate('/admin/measures');
  const save = useAdminMutation(
    (body: NonNullable<ReturnType<typeof checkDraft>['payload']>) =>
      measureId === undefined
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
  const remove = useAdminMutation(() => endpoints.admin.deleteMeasure(measureId ?? ''), {
    onSuccess: done,
  });

  const cube = context.cubes.find((candidate) => candidate.id === draft.cubeId);
  const time = timeDimensionOf(context.dimensions);
  const dimensionIds = cubeDimensionIds(cube, context.dimensions);
  const nameOf = (id: string): string => context.dimensions.find((d) => d.id === id)?.name ?? id;
  const check = checkDraft(draft, context);
  const evaluation = describeEvaluation(draft, cube, context.dimensions, REGISTRY);
  const rules = [draft.defaultRule, ...draft.overrides.map((override) => override.rule)];
  const usesWeighted = rules.includes('weightedAverage');
  const usesCustom = rules.includes('custom');
  const customKeys = REGISTRY.customKeys();
  const weightChoices = context.measures.filter(
    (measure) => measure.cubeId === draft.cubeId && measure.id !== measureId,
  );
  const order = draft.order ?? dimensionIds;
  const freeDimensions = dimensionIds.filter(
    (id) => !draft.overrides.some((override) => override.dimensionId === id),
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

  function moveInOrder(index: number, to: number): void {
    if (to < 0 || to >= order.length || to === index) {
      return;
    }
    const next = [...order];
    const [moved] = next.splice(index, 1);
    next.splice(to, 0, moved as string);
    set({ order: next });
  }

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (check.payload !== undefined) {
      save.mutate(check.payload);
    }
  }

  return (
    <section aria-labelledby="measure-heading">
      <p>
        <Link to="/admin/measures">Measures</Link>
      </p>
      <h2 id="measure-heading">
        {measureId === undefined ? 'New measure' : `Edit ${initial.name}`}
      </h2>
      <form onSubmit={submit} className="admin-form" aria-label="Measure definition">
        <label>
          Cube
          <select
            value={draft.cubeId}
            disabled={measureId !== undefined}
            onChange={(event) =>
              setDraft({
                ...draft,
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
          </select>
        </label>
        <label>
          Measure code
          <input value={draft.code} onChange={(event) => set({ code: event.target.value })} />
        </label>
        <label>
          Measure name
          <input value={draft.name} onChange={(event) => set({ name: event.target.value })} />
        </label>

        <fieldset>
          <legend>Aggregation</legend>
          <RuleSelect
            label="Default rule"
            value={draft.defaultRule}
            customAvailable={customKeys.length > 0}
            onChange={(rule) => set({ defaultRule: rule })}
          />
          <p className="hint">{RULES.find((entry) => entry.rule === draft.defaultRule)?.help}</p>
          <h4>Per-dimension overrides</h4>
          {draft.overrides.length === 0 ? (
            <p>No overrides: every dimension uses the default.</p>
          ) : null}
          {draft.overrides.map((override, index) => (
            <div key={override.dimensionId} className="admin-row">
              <span>{nameOf(override.dimensionId)}</span>
              <RuleSelect
                label={`Rule for ${nameOf(override.dimensionId)}`}
                value={override.rule}
                customAvailable={customKeys.length > 0}
                onChange={(rule) =>
                  set({
                    overrides: draft.overrides.map((o, i) => (i === index ? { ...o, rule } : o)),
                  })
                }
              />
              <button
                type="button"
                onClick={() => set({ overrides: draft.overrides.filter((_, i) => i !== index) })}
              >
                Remove override for {nameOf(override.dimensionId)}
              </button>
            </div>
          ))}
          {freeDimensions.length > 0 ? (
            <label>
              Add an override for
              <select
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
                {freeDimensions.map((id) => (
                  <option key={id} value={id}>
                    {nameOf(id)}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {time === undefined ? (
            <p role="note">Time is not configured, so it cannot be overridden yet.</p>
          ) : null}

          {draft.overrides.length > 0 ? (
            <>
              <h4>Evaluation order</h4>
              <p>
                Dimensions are reduced one at a time in this order. Drag a dimension or use the
                buttons.
              </p>
              <ol aria-label="Evaluation order">
                {order.map((id, index) => (
                  <li
                    key={id}
                    draggable
                    className="admin-row"
                    onDragStart={(event) => event.dataTransfer.setData('text/plain', String(index))}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      moveInOrder(Number(event.dataTransfer.getData('text/plain')), index);
                    }}
                  >
                    {nameOf(id)}
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveInOrder(index, index - 1)}
                    >
                      Move {nameOf(id)} up
                    </button>
                    <button
                      type="button"
                      disabled={index === order.length - 1}
                      onClick={() => moveInOrder(index, index + 1)}
                    >
                      Move {nameOf(id)} down
                    </button>
                  </li>
                ))}
              </ol>
              {draft.order === undefined ? null : (
                <button type="button" onClick={() => set({ order: undefined })}>
                  Reset to the default order
                </button>
              )}
            </>
          ) : null}
          {evaluation.length > 0 ? (
            <ul aria-label="How this measure is evaluated">
              {evaluation.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          ) : null}

          {usesWeighted ? (
            <label>
              Weight measure
              <select
                value={draft.weightMeasureId}
                onChange={(event) => set({ weightMeasureId: event.target.value })}
              >
                <option value="">Choose a measure…</option>
                {weightChoices.map((measure) => (
                  <option key={measure.id} value={measure.id}>
                    {measure.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {usesCustom ? (
            <label>
              Custom aggregator
              <select
                value={draft.customAggregator}
                onChange={(event) => set({ customAggregator: event.target.value })}
              >
                <option value="">Choose an aggregator…</option>
                {customKeys.map((key) => (
                  <option key={key} value={key}>
                    {key}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </fieldset>

        <fieldset>
          <legend>Editing</legend>
          <label>
            <input
              type="checkbox"
              checked={draft.editable}
              onChange={(event) => set({ editable: event.target.checked })}
            />
            Planners can edit this measure
          </label>
          {draft.editable ? (
            <>
              <fieldset>
                <legend>Spread fallback when the existing values are all zero or empty</legend>
                <label>
                  <input
                    type="radio"
                    name="spread"
                    checked={draft.spreadFallback === 'equal'}
                    onChange={() => set({ spreadFallback: 'equal' })}
                  />
                  Spread equally
                </label>
                <label>
                  <input
                    type="radio"
                    name="spread"
                    checked={draft.spreadFallback === 'reject'}
                    onChange={() => set({ spreadFallback: 'reject' })}
                  />
                  Reject the edit
                </label>
              </fieldset>
              <EditableLevels
                dimensions={dimensionIds
                  .map((id) => context.dimensions.find((d) => d.id === id))
                  .filter((d): d is Dimension => d !== undefined)}
                value={draft.editableLevels}
                onChange={(editableLevels) => set({ editableLevels })}
              />
            </>
          ) : null}
        </fieldset>

        <fieldset>
          <legend>Validation of entered values</legend>
          <label>
            Minimum
            <input
              type="number"
              value={draft.min}
              onChange={(event) => set({ min: event.target.value })}
            />
          </label>
          <label>
            Maximum
            <input
              type="number"
              value={draft.max}
              onChange={(event) => set({ max: event.target.value })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.integer}
              onChange={(event) => set({ integer: event.target.checked })}
            />
            Whole numbers only
          </label>
        </fieldset>

        <fieldset>
          <legend>Number format</legend>
          <label>
            Decimals
            <input
              type="number"
              min={0}
              max={6}
              value={draft.decimals}
              onChange={(event) => set({ decimals: event.target.value })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={draft.thousandsSeparator}
              onChange={(event) => set({ thousandsSeparator: event.target.checked })}
            />
            Thousands separator
          </label>
          <label>
            Prefix
            <input value={draft.prefix} onChange={(event) => set({ prefix: event.target.value })} />
          </label>
          <label>
            Suffix
            <input value={draft.suffix} onChange={(event) => set({ suffix: event.target.value })} />
          </label>
          <label>
            Negative numbers
            <select
              value={draft.negativeStyle}
              onChange={(event) =>
                set({ negativeStyle: event.target.value as 'minus' | 'parentheses' })
              }
            >
              <option value="minus">-1,234</option>
              <option value="parentheses">(1,234)</option>
            </select>
          </label>
          <label>
            Shown for an empty value
            <input
              value={draft.nullDisplay}
              onChange={(event) => set({ nullDisplay: event.target.value })}
            />
          </label>
          <table aria-label="Format preview">
            <thead>
              <tr>
                <th scope="col">Stored</th>
                <th scope="col">Shown</th>
              </tr>
            </thead>
            <tbody>
              {PREVIEW_VALUES.map((value) => (
                <tr key={String(value)}>
                  <td>{value === null ? 'empty' : value}</td>
                  <td>{formatMeasureValue(value, previewFormat)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </fieldset>

        {check.problems.length > 0 ? (
          <ul role="alert" aria-label="Problems with this measure">
            {check.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        ) : null}
        <MutationError error={save.error} />
        <button type="submit" disabled={check.payload === undefined || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save measure'}
        </button>
      </form>

      {measureId === undefined ? null : (
        <>
          <button type="button" onClick={() => setConfirmDelete(true)}>
            Delete measure
          </button>
          {confirmDelete ? (
            <div
              role="alertdialog"
              aria-labelledby="delete-measure-heading"
              className="admin-dialog"
            >
              <h4 id="delete-measure-heading">Delete {initial.name}?</h4>
              <p>The measure is removed unless it has values or a worksheet uses it.</p>
              <button
                type="button"
                disabled={remove.isPending}
                onClick={() => remove.mutate(undefined)}
              >
                Confirm delete measure
              </button>
              <button type="button" onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
              <MutationError error={remove.error} />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}

function RuleSelect({
  label,
  value,
  customAvailable,
  onChange,
}: {
  label: string;
  value: AggregationRule;
  customAvailable: boolean;
  onChange: (rule: AggregationRule) => void;
}) {
  return (
    <label>
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value as AggregationRule)}>
        {RULES.map((entry) => (
          <option
            key={entry.rule}
            value={entry.rule}
            disabled={entry.rule === 'custom' && !customAvailable}
          >
            {entry.label}
            {entry.rule === 'custom' && !customAvailable ? ' (none registered)' : ''}
          </option>
        ))}
      </select>
    </label>
  );
}

function EditableLevels({
  dimensions,
  value,
  onChange,
}: {
  dimensions: readonly Dimension[];
  value: Record<string, string[]>;
  onChange: (next: Record<string, string[]>) => void;
}) {
  return (
    <fieldset>
      <legend>Levels where editing is allowed (none ticked means every level)</legend>
      {dimensions.map((dimension) => (
        <fieldset key={dimension.id}>
          <legend>{dimension.name}</legend>
          {dimension.levels.map((level) => (
            <label key={level.id}>
              <input
                type="checkbox"
                checked={value[dimension.id]?.includes(level.id) ?? false}
                onChange={(event) => {
                  const current = value[dimension.id] ?? [];
                  onChange({
                    ...value,
                    [dimension.id]: event.target.checked
                      ? [...current, level.id]
                      : current.filter((id) => id !== level.id),
                  });
                }}
              />
              {level.name}
            </label>
          ))}
        </fieldset>
      ))}
    </fieldset>
  );
}
