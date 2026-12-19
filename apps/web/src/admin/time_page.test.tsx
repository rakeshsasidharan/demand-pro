import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ADMIN, errorResponse, json, renderApp } from '../test_utils';

const CONFIG = {
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2025,
  horizonEndYear: 2027,
};
const model = (timeConfiguration: unknown, modelVersion = 3) =>
  json({
    modelVersion,
    dimensions: [],
    cubes: [],
    measures: [],
    timeConfiguration,
    scenarios: [],
  });
const base = (timeConfiguration: unknown) => ({
  'GET /api/me': json(ADMIN),
  'GET /api/model': model(timeConfiguration),
});
const SAVED = json({ data: {}, modelVersion: 4 });

const lastBody = (calls: Array<{ key: string; init: RequestInit }>) =>
  JSON.parse(
    String(calls.filter((c) => c.key === 'PUT /api/admin/time-configuration').at(-1)?.init.body),
  );

describe('time page', () => {
  it('invites the admin to configure time when none exists, and generates the preview live', async () => {
    renderApp({ route: '/admin/time', routes: base(null) });
    expect(await screen.findByRole('note')).toHaveTextContent('Time has not been configured yet');
    expect(screen.getByRole('heading', { level: 1, name: 'Time' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Generated years' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Extend the horizon' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Generate calendar' })).toBeEnabled();
  });

  it('shows the saved configuration and marks 53-week years with a badge', async () => {
    renderApp({ route: '/admin/time', routes: base(CONFIG) });
    const table = await screen.findByRole('table', { name: 'Generated years' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    const y2026 = within(table).getByRole('cell', { name: '2026' }).closest('tr') as HTMLElement;
    expect(within(y2026).getByText('53 weeks')).toBeInTheDocument();
    expect(
      within(
        within(table).getByRole('cell', { name: '2025' }).closest('tr') as HTMLElement,
      ).queryByText('53 weeks'),
    ).not.toBeInTheDocument();
    for (const title of ['Calendar', 'Generated years', 'Extend the horizon', 'Closed through']) {
      expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
    }
    expect(screen.getByRole('list', { name: 'First weeks' }).children).toHaveLength(4);
    expect(screen.getByRole('list', { name: 'Last weeks' }).children).toHaveLength(4);
    expect(screen.getByLabelText('First year of the horizon')).toHaveValue(2025);
  });

  it('updates the preview as the form changes and shows fiscal options only for fiscal calendars', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/time', routes: base(CONFIG) });
    await screen.findByRole('table', { name: 'Generated years' });
    expect(screen.queryByLabelText('Weekday')).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Calendar type'), 'fiscal_445');
    expect(screen.getByLabelText('Weekday')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Last year of the horizon'));
    await user.type(screen.getByLabelText('Last year of the horizon'), '2029');
    expect(
      within(screen.getByRole('table', { name: 'Generated years' })).getAllByRole('row'),
    ).toHaveLength(6);
  });

  it('blocks saving an invalid horizon and says why', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/time', routes: base(CONFIG) });
    await screen.findByRole('table', { name: 'Generated years' });
    await user.clear(screen.getByLabelText('Last year of the horizon'));
    await user.type(screen.getByLabelText('Last year of the horizon'), '2020');
    expect(screen.getByRole('alert', { name: 'Form problems' })).toHaveTextContent(
      'must not be before',
    );
    expect(screen.getByRole('button', { name: 'Save configuration' })).toBeDisabled();
    expect(screen.queryByRole('table', { name: 'Generated years' })).not.toBeInTheDocument();
    expect(screen.getByText('Nothing to preview')).toBeInTheDocument();
  });

  it('saves the configuration with a PUT of the full configuration', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/time',
      routes: { ...base(CONFIG), 'PUT /api/admin/time-configuration': SAVED },
    });
    await screen.findByRole('table', { name: 'Generated years' });
    await user.selectOptions(screen.getByLabelText('Week starts on'), '7');
    await user.click(screen.getByRole('button', { name: 'Save configuration' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(true));
    expect(lastBody(calls)).toEqual({ ...CONFIG, weekStartDay: 7 });
  });

  it('shows the blocking data when a calendar type change is refused (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/time',
      routes: {
        ...base(CONFIG),
        'PUT /api/admin/time-configuration': json(
          {
            error: {
              code: 'model_constraint',
              message: 'The calendar cannot change while data exists',
              details: {
                blocking: [
                  {
                    kind: 'measure_values',
                    count: 12400,
                    description: 'measure DEMAND has 12,400 values',
                  },
                ],
              },
            },
          },
          409,
        ),
      },
    });
    await screen.findByRole('table', { name: 'Generated years' });
    await user.selectOptions(screen.getByLabelText('Calendar type'), 'fiscal_454');
    expect(
      screen.getByText(/Changing the calendar type regenerates every period/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save configuration' }));
    // Changing the type regenerates every period, so it is confirmed first (UI spec §10.7).
    const dialog = await screen.findByRole('alertdialog', { name: 'Change the calendar type?' });
    expect(dialog).toHaveTextContent('Fiscal 4-5-4');
    await user.click(within(dialog).getByRole('button', { name: 'Change calendar type' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
    expect(within(dialog).getByRole('button', { name: 'Change calendar type' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('saves a calendar type change after the confirmation', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/time',
      routes: { ...base(CONFIG), 'PUT /api/admin/time-configuration': SAVED },
    });
    await screen.findByRole('table', { name: 'Generated years' });
    await user.selectOptions(screen.getByLabelText('Calendar type'), 'fiscal_445');
    await user.click(screen.getByRole('button', { name: 'Save configuration' }));
    expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(false);
    await user.click(await screen.findByRole('button', { name: 'Change calendar type' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(true));
    expect(lastBody(calls)).toMatchObject({ type: 'fiscal_445', fiscalYearStart: { month: 2 } });
  });

  it('shows a refused save that needs no confirmation as an alert in the card', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/time',
      routes: {
        ...base(CONFIG),
        'PUT /api/admin/time-configuration': errorResponse(400, 'validation_failed', 'Not saved'),
      },
    });
    await screen.findByRole('table', { name: 'Generated years' });
    await user.selectOptions(screen.getByLabelText('Week starts on'), '7');
    await user.click(screen.getByRole('button', { name: 'Save configuration' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Not saved');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('extends the horizon by sending the same configuration with a later last year', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/time',
      routes: {
        ...base({ ...CONFIG, closedThrough: '2025-03-01' }),
        'PUT /api/admin/time-configuration': SAVED,
      },
    });
    const input = await screen.findByLabelText('Extend through year');
    expect(input).toHaveValue(2028);
    await user.clear(input);
    await user.type(input, '2030');
    await user.click(screen.getByRole('button', { name: 'Extend horizon' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(true));
    expect(lastBody(calls)).toEqual({
      ...CONFIG,
      horizonEndYear: 2030,
      closedThrough: '2025-03-01',
    });
  });

  it('refuses to shorten the horizon', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/time', routes: base(CONFIG) });
    const input = await screen.findByLabelText('Extend through year');
    await user.clear(input);
    await user.type(input, '2026');
    expect(screen.getByText(/must be after 2027/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Extend horizon' })).toBeDisabled();
  });

  it('sets and clears the closed-through date', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/time',
      routes: { ...base(CONFIG), 'PUT /api/admin/time-configuration': SAVED },
    });
    const date = await screen.findByLabelText('Closed-through date');
    expect(screen.getByText(/No period is closed yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Set closed-through date' })).toBeDisabled();
    await user.type(date, '2025-06-29');
    await user.click(screen.getByRole('button', { name: 'Set closed-through date' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(true));
    expect(lastBody(calls)).toEqual({ ...CONFIG, closedThrough: '2025-06-29' });
  });

  it('can reopen all periods when a date is set', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/time',
      routes: {
        ...base({ ...CONFIG, closedThrough: '2025-06-29' }),
        'PUT /api/admin/time-configuration': SAVED,
      },
    });
    expect(await screen.findByText(/Closed through 2025-06-29/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reopen all periods' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Reopen all periods?' });
    expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Reopen all periods' }));
    await waitFor(() => expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(true));
    expect(lastBody(calls)).toEqual(CONFIG);
  });

  it('offers a retry when the model cannot be loaded', async () => {
    renderApp({
      route: '/admin/time',
      routes: {
        'GET /api/me': json(ADMIN),
        'GET /api/model': errorResponse(500, 'internal_error', 'Boom'),
      },
    });
    expect(
      await screen.findByRole('heading', { name: 'The time configuration could not be loaded' }),
    ).toBeInTheDocument();
  });

  it('keeps the closed-through date when the reopen confirmation is cancelled', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/time',
      routes: base({ ...CONFIG, closedThrough: '2025-06-29' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Reopen all periods' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(calls.some((c) => c.key.startsWith('PUT'))).toBe(false);
    expect(screen.getByLabelText('Closed-through date')).toHaveValue('2025-06-29');
  });

  it('shows a refused extension as an alert in its card', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/time',
      routes: {
        ...base(CONFIG),
        'PUT /api/admin/time-configuration': errorResponse(409, 'conflict', 'Changed elsewhere'),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Extend horizon' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Changed elsewhere');
  });
});
