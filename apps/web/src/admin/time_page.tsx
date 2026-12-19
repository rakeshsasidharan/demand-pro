import {
  UpdateTimeConfigurationSchema,
  type TimeConfiguration,
  type TimeConfigurationType,
} from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { CalendarClockIcon, CircleAlertIcon, InfoIcon } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Controller, useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { useEndpoints } from '../api/api_context';
import { ConfirmDialog } from '../components/confirm_dialog';
import { DataTable, type DataTableColumn } from '../components/data_table';
import { ErrorPage } from '../components/error_page';
import { FormFooter } from '../components/form_footer';
import { PageContainer } from '../components/page_container';
import { PageHeader } from '../components/page_header';
import { PageSkeleton } from '../components/page_skeleton';
import { blockingData, MutationError } from './blocking_errors';
import { previewCalendar, type YearSummary } from './calendar_preview';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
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
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { ItemContent, ItemDescription, ItemGroup, Item, ItemTitle } from '@/components/ui/item';
import { NativeSelect } from '@/components/ui/native_select';

const TYPE_LABELS: Record<TimeConfigurationType, string> = {
  gregorian_iso: 'Gregorian (ISO weeks)',
  fiscal_445: 'Fiscal 4-4-5',
  fiscal_454: 'Fiscal 4-5-4',
  fiscal_544: 'Fiscal 5-4-4',
};
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

interface FormState {
  type: TimeConfigurationType;
  fiscalMonth: string;
  fiscalWeekday: string;
  weekStartDay: string;
  startYear: string;
  endYear: string;
}

const thisYear = (): number => new Date().getFullYear();

function toForm(config: TimeConfiguration | null): FormState {
  return {
    type: config?.type ?? 'gregorian_iso',
    fiscalMonth: String(config?.fiscalYearStart?.month ?? 2),
    fiscalWeekday: String(config?.fiscalYearStart?.weekday ?? 7),
    weekStartDay: String(config?.weekStartDay ?? 1),
    startYear: String(config?.horizonStartYear ?? thisYear()),
    endYear: String(config?.horizonEndYear ?? thisYear() + 2),
  };
}

/** The configuration the form describes. `closedThrough` is carried over from the saved one. */
export function draftFromForm(form: FormState, closedThrough: string | undefined): unknown {
  return {
    type: form.type,
    ...(form.type === 'gregorian_iso'
      ? {}
      : {
          fiscalYearStart: { month: Number(form.fiscalMonth), weekday: Number(form.fiscalWeekday) },
        }),
    weekStartDay: Number(form.weekStartDay),
    horizonStartYear: form.startYear.trim() === '' ? Number.NaN : Number(form.startYear),
    horizonEndYear: form.endYear.trim() === '' ? Number.NaN : Number(form.endYear),
    ...(closedThrough === undefined ? {} : { closedThrough }),
  };
}

/**
 * `/admin/time` (UI spec §10.10): the Calendar settings, the Generated years they produce, a
 * Horizon card to extend it and the Closed-through date. The years update as the settings change.
 */
export function TimePage() {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return (
      <PageContainer>
        <PageSkeleton label="Loading the time configuration" shape="form" />
      </PageContainer>
    );
  }
  if (query.isError) {
    return (
      <PageContainer>
        <ErrorPage
          title="The time configuration could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
          retrying={query.isFetching}
        />
      </PageContainer>
    );
  }
  const saved = query.data.timeConfiguration;
  return (
    <PageContainer>
      <PageHeader title="Time" description="The calendar that cubes and worksheets plan against." />
      {saved === null ? (
        <Alert role="note">
          <InfoIcon aria-hidden="true" />
          <AlertTitle>Time has not been configured yet</AlertTitle>
          <AlertDescription>
            Choose a calendar and a horizon, then save to generate the periods.
          </AlertDescription>
        </Alert>
      ) : null}
      {/* Keyed by version so the forms restart from the saved values after every change. */}
      <CalendarCards key={query.data.modelVersion} saved={saved} />
      {saved === null ? null : (
        <>
          <ExtendHorizonCard key={`h${query.data.modelVersion}`} saved={saved} />
          <ClosedThroughCard key={`c${query.data.modelVersion}`} saved={saved} />
        </>
      )}
    </PageContainer>
  );
}

const YEAR_COLUMNS: readonly DataTableColumn<YearSummary>[] = [
  { id: 'starts', header: 'Starts', value: (year) => year.startDate },
  { id: 'ends', header: 'Ends', value: (year) => year.endDate },
  {
    id: 'weeks',
    header: 'Weeks',
    value: (year) => year.weeks,
    // A long year is marked with a badge, never only with a background colour.
    cell: (year) => (
      <span className="inline-flex h-6 items-center justify-end gap-2">
        {year.weeks}
        {year.longYear ? <Badge variant="secondary">53 weeks</Badge> : null}
      </span>
    ),
    align: 'end',
  },
];

/** The Calendar settings card and, below it, the Generated years it produces. */
function CalendarCards({ saved }: { saved: TimeConfiguration | null }) {
  const endpoints = useEndpoints();
  const id = useId();
  const [confirming, setConfirming] = useState(false);
  const form = useForm<FormState>({ defaultValues: toForm(saved) });
  const values = useWatch({ control: form.control }) as FormState;
  const save = useAdminMutation((config: TimeConfiguration) =>
    endpoints.admin.updateTimeConfiguration(config),
  );
  const draft = useMemo(() => draftFromForm(values, saved?.closedThrough), [values, saved]);
  const result = useMemo(() => previewCalendar(draft), [draft]);
  const fiscal = values.type !== 'gregorian_iso';
  const typeChanged = saved !== null && saved.type !== values.type;

  function run(): void {
    const parsed = UpdateTimeConfigurationSchema.safeParse(draft);
    if (parsed.success) {
      save.mutate(parsed.data, {
        onSuccess: () => {
          setConfirming(false);
          toast.success(saved === null ? 'Calendar generated' : 'Calendar configuration saved');
        },
      });
    }
  }

  const submit = form.handleSubmit(() => {
    // Changing the type regenerates every period, so it is confirmed first (UI spec §10.7).
    if (typeChanged) {
      save.reset();
      setConfirming(true);
    } else {
      run();
    }
  });

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            Calendar
          </CardTitle>
          <CardDescription>Week and fiscal year rules, and the years to generate.</CardDescription>
        </CardHeader>
        <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-6">
          <CardContent>
            <FieldGroup>
              {saved !== null && typeChanged ? (
                <Alert role="note">
                  <InfoIcon aria-hidden="true" />
                  <AlertDescription>
                    Changing the calendar type regenerates every period. This is refused while any
                    measure has values or a worksheet uses the current calendar.
                  </AlertDescription>
                </Alert>
              ) : null}
              <Controller
                name="type"
                control={form.control}
                render={({ field }) => (
                  <Field orientation="responsive">
                    <FieldContent>
                      <FieldLabel htmlFor={`${id}-type`}>Calendar type</FieldLabel>
                      <FieldDescription>
                        Gregorian weeks or one of the fiscal patterns.
                      </FieldDescription>
                    </FieldContent>
                    <NativeSelect {...field} id={`${id}-type`} className="w-56">
                      {Object.entries(TYPE_LABELS).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                )}
              />
              {fiscal ? (
                <FieldSet>
                  <FieldLegend variant="label">Fiscal year starts on the first…</FieldLegend>
                  <FieldGroup className="gap-4">
                    <Controller
                      name="fiscalWeekday"
                      control={form.control}
                      render={({ field }) => (
                        <Field orientation="responsive">
                          <FieldContent>
                            <FieldLabel htmlFor={`${id}-weekday`}>Weekday</FieldLabel>
                          </FieldContent>
                          <NativeSelect {...field} id={`${id}-weekday`} className="w-56">
                            {WEEKDAYS.map((day, index) => (
                              <option key={day} value={index + 1}>
                                {day}
                              </option>
                            ))}
                          </NativeSelect>
                        </Field>
                      )}
                    />
                    <Controller
                      name="fiscalMonth"
                      control={form.control}
                      render={({ field }) => (
                        <Field orientation="responsive">
                          <FieldContent>
                            <FieldLabel htmlFor={`${id}-month`}>on or after the 1st of</FieldLabel>
                          </FieldContent>
                          <NativeSelect {...field} id={`${id}-month`} className="w-56">
                            {MONTHS.map((month, index) => (
                              <option key={month} value={index + 1}>
                                {month}
                              </option>
                            ))}
                          </NativeSelect>
                        </Field>
                      )}
                    />
                  </FieldGroup>
                </FieldSet>
              ) : null}
              <Controller
                name="weekStartDay"
                control={form.control}
                render={({ field }) => (
                  <Field orientation="responsive">
                    <FieldContent>
                      <FieldLabel htmlFor={`${id}-week`}>Week starts on</FieldLabel>
                    </FieldContent>
                    <NativeSelect {...field} id={`${id}-week`} className="w-56">
                      <option value="1">Monday</option>
                      <option value="7">Sunday</option>
                    </NativeSelect>
                  </Field>
                )}
              />
              <Controller
                name="startYear"
                control={form.control}
                render={({ field }) => (
                  <Field orientation="responsive">
                    <FieldContent>
                      <FieldLabel htmlFor={`${id}-start`}>First year of the horizon</FieldLabel>
                    </FieldContent>
                    <Input
                      {...field}
                      id={`${id}-start`}
                      type="number"
                      className="w-32! text-right tabular-nums"
                    />
                  </Field>
                )}
              />
              <Controller
                name="endYear"
                control={form.control}
                render={({ field }) => (
                  <Field orientation="responsive">
                    <FieldContent>
                      <FieldLabel htmlFor={`${id}-end`}>Last year of the horizon</FieldLabel>
                    </FieldContent>
                    <Input
                      {...field}
                      id={`${id}-end`}
                      type="number"
                      className="w-32! text-right tabular-nums"
                    />
                  </Field>
                )}
              />
              {result.ok ? null : (
                <Alert variant="destructive" aria-label="Form problems">
                  <CircleAlertIcon aria-hidden="true" />
                  <AlertTitle>The calendar cannot be saved yet</AlertTitle>
                  <AlertDescription>
                    <ul className="list-disc pl-4">
                      {result.problems.map((problem) => (
                        <li key={problem}>{problem}</li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}
              {confirming ? null : <MutationError error={save.error} />}
            </FieldGroup>
          </CardContent>
          <FormFooter
            submitLabel={saved === null ? 'Generate calendar' : 'Save configuration'}
            pending={save.isPending && !confirming}
            submitDisabled={!result.ok}
          />
        </form>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle role="heading" aria-level={2}>
            Generated years
          </CardTitle>
          <CardDescription>
            {result.ok
              ? `${result.preview.years.length} ${result.preview.years.length === 1 ? 'year' : 'years'}, ${result.preview.weekCount} weeks. 53-week years are marked.`
              : 'The years the calendar settings produce.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          <DataTable
            label="Generated years"
            data={result.ok ? result.preview.years : []}
            getRowId={(year) => year.id}
            name={{ header: 'Year', value: (year) => year.name }}
            columns={YEAR_COLUMNS}
            empty={{
              icon: <CalendarClockIcon aria-hidden="true" />,
              title: 'Nothing to preview',
              description: 'Fix the problems in the calendar settings to see the generated years.',
            }}
          />
          {result.ok ? (
            <div className="grid gap-6 sm:grid-cols-2">
              <WeekList title="First weeks" weeks={result.preview.firstWeeks} />
              <WeekList title="Last weeks" weeks={result.preview.lastWeeks} />
            </div>
          ) : null}
        </CardContent>
      </Card>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(open) => {
          setConfirming(open);
          if (!open) {
            save.reset();
          }
        }}
        title="Change the calendar type?"
        description={`Every period is regenerated on the ${TYPE_LABELS[values.type]} calendar. The change is refused while any measure has values or a worksheet uses the current calendar.`}
        confirmLabel="Change calendar type"
        destructive={false}
        pending={save.isPending}
        blocked={blockingData(save.error).length > 0}
        alert={<MutationError error={save.error} />}
        onConfirm={run}
      />
    </>
  );
}

function WeekList({
  title,
  weeks,
}: {
  title: string;
  weeks: Array<{ id: string; name: string; startDate: string; endDate: string }>;
}) {
  return (
    <FieldSet className="gap-2">
      <FieldLegend variant="label" className="mb-0">
        {title}
      </FieldLegend>
      <ItemGroup aria-label={title} className="gap-2">
        {weeks.map((week) => (
          <Item key={week.id} role="listitem" variant="outline" size="sm">
            <ItemContent className="min-w-0">
              <ItemTitle className="w-full min-w-0">
                <span className="truncate">{week.name}</span>
              </ItemTitle>
              <ItemDescription className="truncate">
                {week.startDate} to {week.endDate}
              </ItemDescription>
            </ItemContent>
          </Item>
        ))}
      </ItemGroup>
    </FieldSet>
  );
}

/** The most the horizon can reach, matching the server's limit. */
const LAST_YEAR = 2200;

function ExtendHorizonCard({ saved }: { saved: TimeConfiguration }) {
  const endpoints = useEndpoints();
  const id = useId();
  const form = useForm<{ year: string }>({
    defaultValues: { year: String(saved.horizonEndYear + 1) },
  });
  const year = useWatch({ control: form.control, name: 'year' });
  const extend = useAdminMutation((config: TimeConfiguration) =>
    endpoints.admin.updateTimeConfiguration(config),
  );
  const target = Number(year);
  const problem =
    year.trim() === '' || !Number.isInteger(target)
      ? 'Enter a year.'
      : target <= saved.horizonEndYear
        ? `The new last year must be after ${saved.horizonEndYear}. Extending only adds periods.`
        : target > LAST_YEAR
          ? `The last year cannot be after ${LAST_YEAR}.`
          : undefined;

  const submit = form.handleSubmit(() => {
    if (problem === undefined) {
      extend.mutate(
        { ...saved, horizonEndYear: target },
        { onSuccess: () => toast.success(`Horizon extended through ${target}`) },
      );
    }
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Extend the horizon
        </CardTitle>
        <CardDescription>
          The horizon currently runs {saved.horizonStartYear}–{saved.horizonEndYear}. Extending adds
          periods and never changes existing ones.
        </CardDescription>
      </CardHeader>
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-6">
        <CardContent className="flex flex-col gap-4">
          <MutationError error={extend.error} />
          <FieldGroup>
            <Controller
              name="year"
              control={form.control}
              render={({ field }) => (
                <Field orientation="responsive" data-invalid={problem !== undefined}>
                  <FieldContent>
                    <FieldLabel htmlFor={`${id}-year`}>Extend through year</FieldLabel>
                    {problem === undefined ? null : <FieldError>{problem}</FieldError>}
                  </FieldContent>
                  <Input
                    {...field}
                    id={`${id}-year`}
                    type="number"
                    className="w-32! text-right tabular-nums"
                    aria-invalid={problem !== undefined}
                  />
                </Field>
              )}
            />
          </FieldGroup>
        </CardContent>
        <FormFooter
          submitLabel="Extend horizon"
          pending={extend.isPending}
          submitDisabled={problem !== undefined}
        />
      </form>
    </Card>
  );
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function ClosedThroughCard({ saved }: { saved: TimeConfiguration }) {
  const endpoints = useEndpoints();
  const id = useId();
  const [reopening, setReopening] = useState(false);
  const form = useForm<{ date: string }>({ defaultValues: { date: saved.closedThrough ?? '' } });
  const date = useWatch({ control: form.control, name: 'date' });
  const update = useAdminMutation((closedThrough: string | undefined) => {
    const next: TimeConfiguration = { ...saved };
    delete next.closedThrough;
    if (closedThrough !== undefined) {
      next.closedThrough = closedThrough;
    }
    return endpoints.admin.updateTimeConfiguration(next);
  });
  const valid = DATE.test(date) && !Number.isNaN(Date.parse(date));

  const submit = form.handleSubmit(() => {
    if (valid) {
      update.mutate(date, { onSuccess: () => toast.success(`Periods closed through ${date}`) });
    }
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>
          Closed through
        </CardTitle>
        <CardDescription className="max-w-prose">
          Periods that end on or before this date are closed: worksheet edits to them are refused
          straight away. Admin imports can still write to closed periods.
        </CardDescription>
        {saved.closedThrough === undefined ? null : (
          <CardAction>
            <Button type="button" variant="outline" size="sm" onClick={() => setReopening(true)}>
              Reopen all periods
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <form onSubmit={(event) => void submit(event)} noValidate className="flex flex-col gap-6">
        <CardContent className="flex flex-col gap-4">
          <MutationError error={reopening ? undefined : update.error} />
          <FieldGroup>
            <Controller
              name="date"
              control={form.control}
              render={({ field }) => (
                <Field orientation="responsive">
                  <FieldContent>
                    <FieldLabel htmlFor={`${id}-date`}>Closed-through date</FieldLabel>
                    <FieldDescription>
                      {saved.closedThrough === undefined
                        ? 'No period is closed yet.'
                        : `Closed through ${saved.closedThrough}.`}
                    </FieldDescription>
                  </FieldContent>
                  <Input {...field} id={`${id}-date`} type="date" className="w-40!" />
                </Field>
              )}
            />
          </FieldGroup>
        </CardContent>
        <FormFooter
          submitLabel="Set closed-through date"
          pending={update.isPending && !reopening}
          submitDisabled={!valid}
        />
      </form>
      <ConfirmDialog
        open={reopening}
        onOpenChange={(open) => {
          setReopening(open);
          if (!open) {
            update.reset();
          }
        }}
        title="Reopen all periods?"
        description={`Every period closed through ${saved.closedThrough ?? 'the closed-through date'} accepts worksheet edits again.`}
        confirmLabel="Reopen all periods"
        destructive={false}
        pending={update.isPending}
        alert={<MutationError error={update.error} />}
        onConfirm={() => {
          form.setValue('date', '');
          update.mutate(undefined, {
            onSuccess: () => {
              setReopening(false);
              toast.success('All periods reopened');
            },
          });
        }}
      />
    </Card>
  );
}
