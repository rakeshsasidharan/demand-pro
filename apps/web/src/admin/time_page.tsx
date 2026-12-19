import {
  UpdateTimeConfigurationSchema,
  type TimeConfiguration,
  type TimeConfigurationType,
} from '@demandpro/domain';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { useEndpoints } from '../api/api_context';
import { ErrorPage } from '../components/error_page';
import { PageSkeleton } from '../components/page_skeleton';
import { MutationError } from './blocking_errors';
import { previewCalendar } from './calendar_preview';
import { MODEL_KEY, useAdminMutation } from './use_admin_mutation';
import { Button } from '@/components/ui/button';
import { FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native_select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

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

/** `/admin/time`: the time configuration, a preview of the generated calendar, horizon and closed-through date. */
export function TimePage() {
  const endpoints = useEndpoints();
  const query = useQuery({
    queryKey: MODEL_KEY,
    queryFn: ({ signal }) => endpoints.model(signal),
  });
  if (query.isPending) {
    return <PageSkeleton label="Loading the time configuration" />;
  }
  if (query.isError) {
    return (
      <ErrorPage
        title="The time configuration could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    );
  }
  const saved = query.data.timeConfiguration;
  return (
    <section aria-labelledby="time-heading">
      <p>
        <Link to="/admin">Model administration</Link>
      </p>
      <h2 id="time-heading">Time</h2>
      {saved === null ? (
        <p role="note">
          Time has not been configured yet. Choose a calendar and a horizon, then save to generate
          the periods.
        </p>
      ) : null}
      {/* Keyed by version so the forms restart from the saved values after every change. */}
      <ConfigurationForm key={query.data.modelVersion} saved={saved} />
      {saved === null ? null : (
        <>
          <ExtendHorizonForm key={`h${query.data.modelVersion}`} saved={saved} />
          <ClosedThroughForm key={`c${query.data.modelVersion}`} saved={saved} />
        </>
      )}
    </section>
  );
}

function ConfigurationForm({ saved }: { saved: TimeConfiguration | null }) {
  const endpoints = useEndpoints();
  const [form, setForm] = useState(() => toForm(saved));
  const save = useAdminMutation((config: TimeConfiguration) =>
    endpoints.admin.updateTimeConfiguration(config),
  );
  const draft = useMemo(() => draftFromForm(form, saved?.closedThrough), [form, saved]);
  const result = useMemo(() => previewCalendar(draft), [draft]);
  const fiscal = form.type !== 'gregorian_iso';
  const set = (patch: Partial<FormState>): void => setForm({ ...form, ...patch });

  function submit(event: FormEvent): void {
    event.preventDefault();
    const parsed = UpdateTimeConfigurationSchema.safeParse(draft);
    if (parsed.success) {
      save.mutate(parsed.data);
    }
  }

  return (
    <form onSubmit={submit} className="form-stack" aria-labelledby="config-heading">
      <h3 id="config-heading">Calendar configuration</h3>
      <label>
        Calendar type
        <NativeSelect
          value={form.type}
          onChange={(event) => set({ type: event.target.value as TimeConfigurationType })}
        >
          {Object.entries(TYPE_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </label>
      {fiscal ? (
        <FieldSet>
          <FieldLegend>Fiscal year starts on the first…</FieldLegend>
          <label>
            Weekday
            <NativeSelect
              value={form.fiscalWeekday}
              onChange={(event) => set({ fiscalWeekday: event.target.value })}
            >
              {WEEKDAYS.map((day, index) => (
                <option key={day} value={index + 1}>
                  {day}
                </option>
              ))}
            </NativeSelect>
          </label>
          <label>
            on or after the 1st of
            <NativeSelect
              value={form.fiscalMonth}
              onChange={(event) => set({ fiscalMonth: event.target.value })}
            >
              {MONTHS.map((month, index) => (
                <option key={month} value={index + 1}>
                  {month}
                </option>
              ))}
            </NativeSelect>
          </label>
        </FieldSet>
      ) : null}
      <label>
        Week starts on
        <NativeSelect
          value={form.weekStartDay}
          onChange={(event) => set({ weekStartDay: event.target.value })}
        >
          <option value="1">Monday</option>
          <option value="7">Sunday</option>
        </NativeSelect>
      </label>
      <label>
        First year of the horizon
        <Input
          type="number"
          value={form.startYear}
          onChange={(event) => set({ startYear: event.target.value })}
        />
      </label>
      <label>
        Last year of the horizon
        <Input
          type="number"
          value={form.endYear}
          onChange={(event) => set({ endYear: event.target.value })}
        />
      </label>
      {result.ok ? null : (
        <ul role="alert" aria-label="Form problems">
          {result.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      <MutationError error={save.error} />
      {saved !== null && saved.type !== form.type ? (
        <p role="note">
          Changing the calendar type regenerates every period. This is refused while any measure has
          values or a worksheet uses the current calendar.
        </p>
      ) : null}
      <Button type="submit" disabled={!result.ok || save.isPending}>
        {save.isPending ? 'Saving…' : saved === null ? 'Generate calendar' : 'Save configuration'}
      </Button>
      {save.isSuccess ? <p role="status">Configuration saved.</p> : null}
      {result.ok ? <PreviewView preview={result.preview} /> : null}
    </form>
  );
}

function PreviewView({
  preview,
}: {
  preview: Extract<ReturnType<typeof previewCalendar>, { ok: true }>['preview'];
}) {
  return (
    <section aria-labelledby="preview-heading">
      <h3 id="preview-heading">Calendar preview</h3>
      <p>
        {preview.years.length} {preview.years.length === 1 ? 'year' : 'years'}, {preview.weekCount}{' '}
        weeks. 53-week years are highlighted.
      </p>
      <Table aria-label="Generated years">
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Year</TableHead>
            <TableHead scope="col">Starts</TableHead>
            <TableHead scope="col">Ends</TableHead>
            <TableHead scope="col">Weeks</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {preview.years.map((year) => (
            <TableRow
              key={year.id}
              data-long-year={year.longYear ? 'true' : undefined}
              className={year.longYear ? 'bg-chart-5/20 font-semibold' : undefined}
            >
              <TableHead scope="row">{year.name}</TableHead>
              <TableCell>{year.startDate}</TableCell>
              <TableCell>{year.endDate}</TableCell>
              <TableCell>
                {year.weeks}
                {year.longYear ? ' (53-week year)' : ''}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <WeekList title="First weeks" weeks={preview.firstWeeks} />
      <WeekList title="Last weeks" weeks={preview.lastWeeks} />
    </section>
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
    <>
      <h4>{title}</h4>
      <ul aria-label={title}>
        {weeks.map((week) => (
          <li key={week.id}>
            {week.name}: {week.startDate} to {week.endDate}
          </li>
        ))}
      </ul>
    </>
  );
}

function ExtendHorizonForm({ saved }: { saved: TimeConfiguration }) {
  const endpoints = useEndpoints();
  const [year, setYear] = useState(String(saved.horizonEndYear + 1));
  const extend = useAdminMutation((config: TimeConfiguration) =>
    endpoints.admin.updateTimeConfiguration(config),
  );
  const target = Number(year);
  const problem =
    year.trim() === '' || !Number.isInteger(target)
      ? 'Enter a year.'
      : target <= saved.horizonEndYear
        ? `The new last year must be after ${saved.horizonEndYear}. Extending only adds periods.`
        : target > 2200
          ? 'The last year cannot be after 2200.'
          : undefined;

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (problem === undefined) {
      extend.mutate({ ...saved, horizonEndYear: target });
    }
  }

  return (
    <form onSubmit={submit} className="form-stack" aria-labelledby="extend-heading">
      <h3 id="extend-heading">Extend the horizon</h3>
      <p>
        The horizon currently runs {saved.horizonStartYear}–{saved.horizonEndYear}. Extending adds
        periods and never changes existing ones.
      </p>
      <label>
        Extend through year
        <Input type="number" value={year} onChange={(event) => setYear(event.target.value)} />
      </label>
      {problem === undefined ? null : <p role="alert">{problem}</p>}
      <MutationError error={extend.error} />
      <Button type="submit" disabled={problem !== undefined || extend.isPending}>
        Extend horizon
      </Button>
    </form>
  );
}

function ClosedThroughForm({ saved }: { saved: TimeConfiguration }) {
  const endpoints = useEndpoints();
  const [date, setDate] = useState(saved.closedThrough ?? '');
  const update = useAdminMutation((closedThrough: string | undefined) => {
    const next: TimeConfiguration = { ...saved };
    delete next.closedThrough;
    if (closedThrough !== undefined) {
      next.closedThrough = closedThrough;
    }
    return endpoints.admin.updateTimeConfiguration(next);
  });
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date));

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (valid) {
      update.mutate(date);
    }
  }

  return (
    <form onSubmit={submit} className="form-stack" aria-labelledby="closed-heading">
      <h3 id="closed-heading">Closed through</h3>
      <p>
        Periods that end on or before this date are closed: worksheet edits to them are refused
        straight away. Admin imports can still write to closed periods.{' '}
        {saved.closedThrough === undefined
          ? 'No period is closed yet.'
          : `Closed through ${saved.closedThrough}.`}
      </p>
      <label>
        Closed-through date
        <Input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
      </label>
      <MutationError error={update.error} />
      <div className="row-inline">
        <Button type="submit" disabled={!valid || update.isPending}>
          Set closed-through date
        </Button>
        {saved.closedThrough === undefined ? null : (
          <Button
            type="button"
            disabled={update.isPending}
            onClick={() => {
              setDate('');
              update.mutate(undefined);
            }}
          >
            Reopen all periods
          </Button>
        )}
      </div>
    </form>
  );
}
