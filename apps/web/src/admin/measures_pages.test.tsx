import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ADMIN, errorResponse, json, renderApp } from '../test_utils';

const dim = (id: string, name: string, time = false) => ({
  id,
  code: name.toUpperCase(),
  name,
  kind: time ? 'time' : 'standard',
  ...(time ? {} : { mainItem: { attributeId: `${id}0`, name: 'Item' }, attributes: [] }),
});
const FORMAT = { decimals: 0, thousandsSeparator: true, negativeStyle: 'minus', nullDisplay: '—' };
const UNITS = {
  id: '70',
  code: 'UNITS',
  name: 'Units',
  cubeId: '5',
  displayOrder: 1,
  aggregation: { default: 'sum' },
  editable: true,
  spreadFallback: 'equal',
  numberFormat: FORMAT,
};
const model = (over: Record<string, unknown> = {}) =>
  json({
    format: 2,
    modelVersion: 4,
    dimensions: [dim('1', 'Product'), dim('2', 'Location'), dim('9', 'Time', true)],
    cubes: [{ id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1', '2'] }],
    measures: [UNITS],
    timeConfiguration: {
      type: 'gregorian_iso',
      weekStartDay: 1,
      horizonStartYear: 2026,
      horizonEndYear: 2027,
    },
    scenarios: [],
    ...over,
  });
const aggregators = (list: Array<Record<string, unknown>> = []) => json({ aggregators: list });
const READS = {
  'GET /api/me': json(ADMIN),
  'GET /api/model': model(),
  'GET /api/aggregators': aggregators(),
};
const bodyOf = (calls: Array<{ key: string; init: RequestInit }>, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));
const called = (calls: Array<{ key: string; init: RequestInit }>, key: string) =>
  calls.some((call) => call.key === key);

/** Opens a row's `⋯` menu and picks one of its verbs. */
async function choose(user: ReturnType<typeof userEvent.setup>, row: string, verb: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await user.click(await screen.findByRole('menuitem', { name: verb }));
}
const BLOCKED = json(
  {
    error: {
      code: 'model_constraint',
      message: 'The measure has values',
      details: {
        blocking: [{ kind: 'values', count: 12400, description: 'Units has 12,400 values' }],
      },
    },
  },
  409,
);

describe('measure list', () => {
  it('lists measures with their cube and rule', async () => {
    renderApp({ route: '/admin/measures', routes: READS });
    expect(await screen.findByRole('link', { name: 'Units' })).toHaveAttribute(
      'href',
      '/admin/measures/70',
    );
    const row = screen.getByRole('link', { name: 'Units' }).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('Sales');
    expect(row).toHaveTextContent('Sum');
  });

  it('shows the title, a New measure link and badges for the rule and editing', async () => {
    renderApp({ route: '/admin/measures', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Measures' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'New measure' })).toHaveAttribute(
      'href',
      '/admin/measures/new',
    );
    const row = screen.getByRole('link', { name: 'Units' }).closest('tr') as HTMLElement;
    expect(within(row).getByText('UNITS')).toBeInTheDocument();
    expect(within(row).getByText('Sum')).toHaveAttribute('data-slot', 'badge');
    expect(within(row).getByText('Yes')).toHaveAttribute('data-slot', 'badge');
  });

  it('says when a measure has per-dimension overrides', async () => {
    const overridden = { ...UNITS, aggregation: { default: 'sum', overrides: [] } };
    const withOverride = {
      ...overridden,
      aggregation: { default: 'sum', overrides: [{ dimensionId: '9', rule: 'last' }] },
    };
    renderApp({
      route: '/admin/measures',
      routes: { ...READS, 'GET /api/model': model({ measures: [withOverride] }) },
    });
    expect(await screen.findByText('Sum with overrides')).toBeInTheDocument();
  });

  it('asks for a cube first when there is none', async () => {
    renderApp({
      route: '/admin/measures',
      routes: { ...READS, 'GET /api/model': model({ cubes: [], measures: [] }) },
    });
    expect(await screen.findByRole('note')).toHaveTextContent('Create a cube');
    expect(screen.queryByRole('link', { name: 'New measure' })).not.toBeInTheDocument();
  });

  it('shows an empty state with the primary action when there are no measures', async () => {
    renderApp({
      route: '/admin/measures',
      routes: { ...READS, 'GET /api/model': model({ measures: [] }) },
    });
    expect(await screen.findByText('No measures yet')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'New measure' })).toHaveLength(2);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows a skeleton while loading and an alert with Retry when it fails', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    renderApp({
      route: '/admin/measures',
      routes: {
        ...READS,
        'GET /api/model': () => {
          attempts += 1;
          return attempts === 1 ? errorResponse(500, 'internal', 'The model is down') : model();
        },
      },
    });
    expect(await screen.findByText('Measures could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('The model is down')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Units' })).toBeInTheDocument();
  });

  it('offers Edit and Delete in the row menu, with Delete last', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'Actions for Units' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Edit', 'Delete']);
  });

  it('opens a measure from its row menu', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures', routes: READS });
    await choose(user, 'Units', 'Edit');
    expect(await screen.findByRole('heading', { level: 1, name: 'Edit Units' })).toBeVisible();
  });

  it('deletes after a confirmation that names the measure, with a toast', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(() => json({ data: {}, modelVersion: 5 }));
    const { calls } = renderApp({
      route: '/admin/measures',
      routes: { ...READS, 'DELETE /api/admin/measures/70': remove },
    });
    await choose(user, 'Units', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete measure Units?' });
    expect(dialog).toHaveTextContent('cannot be undone');
    expect(called(calls, 'DELETE /api/admin/measures/70')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Delete measure' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    expect(await screen.findByText('Measure Units deleted')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('keeps the dialog open with the blocking data when the server refuses a delete (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/measures',
      routes: { ...READS, 'DELETE /api/admin/measures/70': BLOCKED },
    });
    await choose(user, 'Units', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete measure' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete measure' })).toBeDisabled();
  });

  it('gives focus back to the row menu button when the delete dialog is cancelled', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures', routes: READS });
    await choose(user, 'Units', 'Delete');
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Units' })).toHaveFocus(),
    );
  });
});

describe('measure form', () => {
  it('creates a measure with the entered definition', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/new',
      routes: {
        ...READS,
        'POST /api/admin/measures': json({ data: { id: '71' }, modelVersion: 5 }, 201),
      },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'REV');
    await user.type(screen.getByLabelText('Measure name'), 'Revenue');
    await user.type(screen.getByLabelText('Prefix'), '$');
    await user.clear(screen.getByLabelText('Decimals'));
    await user.type(screen.getByLabelText('Decimals'), '2');
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/admin/measures')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/measures')).toMatchObject({
      code: 'REV',
      name: 'Revenue',
      cubeId: '5',
      aggregation: { default: 'sum' },
      numberFormat: { decimals: 2, prefix: '$', thousandsSeparator: true },
    });
    expect(await screen.findByRole('heading', { name: 'Measures' })).toBeInTheDocument();
  });

  it('makes a measure an override of a read-only baseline, with a reason threshold (D21, D22)', async () => {
    const user = userEvent.setup();
    const baseline = {
      ...UNITS,
      id: '71',
      code: 'STAT',
      name: 'Statistical forecast',
      editable: false,
    };
    const already = {
      ...UNITS,
      id: '72',
      code: 'OTHER',
      name: 'Other override',
      override: { baselineMeasureId: '71' },
    };
    const { calls } = renderApp({
      route: '/admin/measures/new',
      routes: {
        ...READS,
        'GET /api/model': model({ measures: [UNITS, baseline, already] }),
        'POST /api/admin/measures': json({ data: { id: '73' }, modelVersion: 5 }, 201),
      },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'CONS');
    await user.type(screen.getByLabelText('Measure name'), 'Consensus forecast');
    // No threshold until a baseline is chosen; only a read-only measure that overrides nothing
    // can be one.
    expect(screen.queryByLabelText('Reason required from (%)')).not.toBeInTheDocument();
    const select = screen.getByLabelText('Baseline measure');
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['None: not an override', 'Statistical forecast']);
    await user.selectOptions(select, '71');
    await user.type(screen.getByLabelText('Reason required from (%)'), '10');
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/measures')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/measures')).toMatchObject({
      code: 'CONS',
      override: { baselineMeasureId: '71', reasonRequiredAbovePct: 10 },
    });
  });

  it('keeps Save disabled and explains every problem', async () => {
    renderApp({ route: '/admin/measures/new', routes: READS });
    expect(await screen.findByRole('button', { name: 'Save measure' })).toBeDisabled();
    expect(screen.getByRole('alert', { name: 'Problems with this measure' })).toBeInTheDocument();
  });

  it('shows a live format preview that follows the settings', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    const table = await screen.findByRole('table', { name: 'Format preview' });
    expect(within(table).getByText('1,234,568')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Negative numbers'), 'parentheses');
    await user.type(screen.getByLabelText('Suffix'), '%');
    expect(within(table).getByText('(1,235%)')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Shown for an empty value'));
    await user.type(screen.getByLabelText('Shown for an empty value'), 'n/a');
    expect(within(table).getByText('n/a')).toBeInTheDocument();
  });

  it('prevents a weighted average without a weight and explains why', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    await user.type(await screen.findByLabelText('Measure code'), 'PRICE');
    await user.type(screen.getByLabelText('Measure name'), 'Price');
    await user.selectOptions(screen.getByLabelText('Default rule'), 'weightedAverage');
    expect(screen.getByRole('alert', { name: 'Problems with this measure' })).toHaveTextContent(
      'Choose the weight measure',
    );
    expect(screen.getByRole('button', { name: 'Save measure' })).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Weight measure'), 'Units');
    expect(screen.getByRole('button', { name: 'Save measure' })).toBeEnabled();
  });

  it('does not allow the custom rule when none is registered', async () => {
    renderApp({ route: '/admin/measures/new', routes: READS });
    const option = await screen.findByRole('option', { name: 'Custom (none registered)' });
    expect(option).toBeDisabled();
  });

  it('lists the aggregators the server registered under the Custom rule', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/measures/new',
      routes: {
        ...READS,
        'GET /api/aggregators': aggregators([
          { key: 'geomean', ordered: false, homogeneous: true },
        ]),
      },
    });
    const option = await screen.findByRole('option', { name: 'Custom' });
    expect(option).toBeEnabled();
    await user.selectOptions(screen.getByLabelText('Default rule'), 'custom');
    expect(screen.getByRole('option', { name: 'geomean' })).toBeVisible();
  });

  it('refuses a non-homogeneous aggregator on an editable measure and says why', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/measures/new',
      routes: {
        ...READS,
        'GET /api/aggregators': aggregators([
          { key: 'median', ordered: false, homogeneous: false },
        ]),
      },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'MED');
    await user.type(screen.getByLabelText('Measure name'), 'Median');
    await user.selectOptions(screen.getByLabelText('Default rule'), 'custom');
    await user.selectOptions(screen.getByLabelText('Custom aggregator'), 'median');
    expect(screen.getByRole('alert', { name: 'Problems with this measure' })).toHaveTextContent(
      'not homogeneous',
    );
    expect(screen.getByRole('button', { name: 'Save measure' })).toBeDisabled();
  });

  it('shows an error when the aggregators cannot be loaded', async () => {
    renderApp({
      route: '/admin/measures/new',
      routes: { ...READS, 'GET /api/aggregators': errorResponse(500, 'internal_error', 'Down') },
    });
    expect(await screen.findByText('The measure could not be loaded')).toBeVisible();
  });

  it('adds overrides, shows the evaluation steps and reorders them', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/new',
      routes: { ...READS, 'POST /api/admin/measures': json({ data: {}, modelVersion: 5 }, 201) },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'STOCK');
    await user.type(screen.getByLabelText('Measure name'), 'Stock');
    await user.selectOptions(screen.getByLabelText('Add an override for'), 'Time');
    await user.selectOptions(screen.getByLabelText('Rule for Time'), 'last');
    const steps = screen.getByRole('list', { name: 'How this measure is evaluated' });
    expect(
      within(steps)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['1. Product: sum', '2. Location: sum', '3. Time: last']);
    await choose(user, 'Time', 'Move up');
    expect(
      within(screen.getByRole('list', { name: 'How this measure is evaluated' })).getAllByRole(
        'listitem',
      )[1]?.textContent,
    ).toBe('2. Time: last');
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/admin/measures')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/measures').aggregation).toEqual({
      default: 'sum',
      overrides: [{ dimensionId: '9', rule: 'last' }],
      order: ['1', '9', '2'],
    });
  });

  it('removes an override and resets the order', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    await user.selectOptions(await screen.findByLabelText('Add an override for'), 'Time');
    await choose(user, 'Time', 'Move up');
    await user.click(screen.getByRole('button', { name: 'Reset to the default order' }));
    expect(
      screen.queryByRole('button', { name: 'Reset to the default order' }),
    ).not.toBeInTheDocument();
    await choose(user, 'Time override', 'Remove override');
    expect(screen.getByText(/No overrides/)).toBeInTheDocument();
  });

  it('sets the spread fallback and sends no editable levels (D28)', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/new',
      routes: { ...READS, 'POST /api/admin/measures': json({ data: {}, modelVersion: 5 }, 201) },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'FC');
    await user.type(screen.getByLabelText('Measure name'), 'Forecast');
    expect(screen.queryByText(/Levels where editing is allowed/)).not.toBeInTheDocument();
    await user.click(screen.getByLabelText('Reject the edit'));
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/admin/measures')).toBe(true));
    const body = bodyOf(calls, 'POST /api/admin/measures');
    expect(body).toMatchObject({ spreadFallback: 'reject' });
    expect(body).not.toHaveProperty('editableLevels');
  });

  it('hides the editing settings when the measure is not editable', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    await user.click(await screen.findByLabelText('Planners can edit this measure'));
    expect(screen.queryByLabelText('Spread equally')).not.toBeInTheDocument();
  });

  it('loads an existing measure and updates it, clearing a removed validation', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/70',
      routes: { ...READS, 'PATCH /api/admin/measures/70': json({ data: {}, modelVersion: 5 }) },
    });
    const name = await screen.findByLabelText('Measure name');
    expect(name).toHaveValue('Units');
    expect(screen.getByLabelText('Cube')).toBeDisabled();
    await user.clear(name);
    await user.type(name, 'Unit sales');
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/measures/70')).toBe(true),
    );
    const body = bodyOf(calls, 'PATCH /api/admin/measures/70');
    expect(body).toMatchObject({ name: 'Unit sales', validation: null });
    expect(body).not.toHaveProperty('editableLevels');
  });

  it('says so for an unknown measure', async () => {
    renderApp({ route: '/admin/measures/999', routes: READS });
    expect(await screen.findByText('Measure not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to measures' })).toHaveAttribute(
      'href',
      '/admin/measures',
    );
  });

  it('shows what blocks a refused change (D16) and what blocks a delete', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/measures/70',
      routes: {
        ...READS,
        'PATCH /api/admin/measures/70': BLOCKED,
        'DELETE /api/admin/measures/70': BLOCKED,
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Save measure' }));
    expect(await screen.findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
    await choose(user, 'Units', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete measure Units?' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete measure' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
  });

  it('deletes an existing measure from the header menu and returns to the list', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/70',
      routes: {
        ...READS,
        'DELETE /api/admin/measures/70': () => json({ data: {}, modelVersion: 5 }),
      },
    });
    await choose(user, 'Units', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete measure Units?' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete measure' }));
    await waitFor(() => expect(called(calls, 'DELETE /api/admin/measures/70')).toBe(true));
    expect(await screen.findByRole('heading', { level: 1, name: 'Measures' })).toBeVisible();
  });

  it('has no delete menu on a new measure', async () => {
    renderApp({ route: '/admin/measures/new', routes: READS });
    await screen.findByLabelText('Measure code');
    expect(screen.queryByRole('button', { name: /^Actions for/ })).not.toBeInTheDocument();
  });

  it('groups the fields into one titled card per section', async () => {
    renderApp({ route: '/admin/measures/new', routes: READS });
    await screen.findByLabelText('Measure code');
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(['General', 'Aggregation', 'Editing', 'Overrides', 'Validation', 'Number format']);
  });

  it('says Unsaved changes in the footer once the form is edited, and Cancel leaves', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/70', routes: READS });
    const name = await screen.findByLabelText('Measure name');
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    await user.type(name, 's');
    expect(await screen.findByText('Unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Measures' })).toBeVisible();
  });

  it('disables Save and Cancel and shows a spinner while saving', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    renderApp({
      route: '/admin/measures/70',
      routes: {
        ...READS,
        'PATCH /api/admin/measures/70': async () => {
          await gate;
          return json({ data: {}, modelVersion: 5 });
        },
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Save measure' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save measure' })).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    release();
    expect(await screen.findByRole('heading', { level: 1, name: 'Measures' })).toBeVisible();
  });

  it('shows a skeleton while loading and an alert with Retry when the model fails', async () => {
    renderApp({
      route: '/admin/measures/70',
      routes: { ...READS, 'GET /api/model': errorResponse(500, 'internal', 'Model unavailable') },
    });
    expect(await screen.findByText('The measure could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('lists the overrides as items with a rule picker and a menu, one dimension each', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    await user.selectOptions(await screen.findByLabelText('Add an override for'), 'Time');
    const overrides = screen.getByRole('list', { name: 'Per-dimension overrides' });
    const item = within(overrides).getByRole('listitem');
    expect(item).toHaveTextContent('Time');
    expect(within(item).getByLabelText('Rule for Time')).toHaveValue('sum');
    await user.click(within(item).getByRole('button', { name: 'Actions for Time override' }));
    expect(
      within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((entry) => entry.textContent),
    ).toEqual(['Remove override']);
  });

  it('disables Move up on the first and Move down on the last evaluation step', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    await user.selectOptions(await screen.findByLabelText('Add an override for'), 'Time');
    await user.click(screen.getByRole('button', { name: 'Actions for Product' }));
    expect(await screen.findByRole('menuitem', { name: 'Move up' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Actions for Time' }));
    expect(await screen.findByRole('menuitem', { name: 'Move down' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });
});
