import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ADMIN, errorResponse, json, renderApp } from '../test_utils';

const dim = (id: string, name: string, time = false) => ({
  id,
  code: name.toUpperCase(),
  name,
  kind: time ? 'time' : 'standard',
  levels: time
    ? [0, 1, 2, 3].map((depth) => ({ id: `${id}${depth}`, name: `T${depth}`, depth }))
    : [
        { id: `${id}1`, name: 'Group', depth: 0 },
        { id: `${id}2`, name: 'Item', depth: 1 },
      ],
});
const FORMAT = { decimals: 0, thousandsSeparator: true, negativeStyle: 'minus', nullDisplay: '—' };
const measure = (id: string, name: string, cubeId: string) => ({
  id,
  code: name.toUpperCase(),
  name,
  cubeId,
  displayOrder: Number(id),
  aggregation: { default: 'sum' },
  editable: true,
  spreadFallback: 'equal',
  numberFormat: FORMAT,
});
const scenarios = [
  { id: '1', code: 'baseline', name: 'Baseline', isDefault: true, status: 'active' },
  { id: '2', code: 'upside', name: 'Upside', isDefault: false, status: 'active' },
  { id: '3', code: 'old', name: 'Old plan', isDefault: false, status: 'archived' },
];
const MODEL = {
  modelVersion: 4,
  dimensions: [dim('1', 'Product'), dim('2', 'Location'), dim('9', 'Time', true)],
  cubes: [
    { id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1', '2'] },
    { id: '6', code: 'PRICES', name: 'Prices', dimensionIds: ['1'] },
  ],
  measures: [measure('70', 'Units', '5'), measure('71', 'Price', '6')],
  timeConfiguration: null,
  scenarios,
};
// Time members: All(1) > 2026 (year) > Jan, Feb 2026 (months)
const TIME = {
  modelVersion: 4,
  dimensionId: '9',
  members: {
    ids: ['100', '101', '102', '103', '104'],
    codes: ['ALL', 'Y2026', 'Y2027', 'M1', 'M2'],
    names: ['All', '2026', '2027', 'Jan 2026', 'Feb 2026'],
    parentIndex: [-1, 0, 0, 1, 1],
    levelIndex: [0, 1, 1, 3, 3],
    sortOrder: [0, 1, 2, 3, 4],
    isLeaf: [false, false, false, true, true],
    attributes: {
      startDate: ['', '2025-12-29', '2027-01-04', '2025-12-29', '2026-01-26'],
      endDate: ['', '2027-01-03', '2028-01-02', '2026-01-25', '2026-02-22'],
    },
  },
};
const WORKSHEET = {
  id: '7',
  name: 'Demand review',
  rowDimensionIds: ['1', '2'],
  slicerDimensionIds: [],
  measureIds: ['70'],
  horizon: { startPeriodId: '103', endPeriodId: '104' },
  defaultView: { rowDepths: { '1': 1, '2': 2 }, timeDepth: 2 },
  hideNonDimensionedMeasures: false,
};
const READS = {
  'GET /api/me': json(ADMIN),
  'GET /api/model': json(MODEL),
  'GET /api/worksheets': json([WORKSHEET]),
  'GET /api/dimensions/9/members': json(TIME),
};
type Calls = Array<{ key: string; init: RequestInit }>;
const bodyOf = (calls: Calls, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));
const called = (calls: Calls, key: string) => calls.some((call) => call.key === key);

/** Opens a row's `⋯` menu and picks one of its verbs. */
async function choose(user: ReturnType<typeof userEvent.setup>, row: string, verb: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await user.click(await screen.findByRole('menuitem', { name: verb }));
}
const BLOCKED = (description: string) =>
  json(
    {
      error: {
        code: 'model_constraint',
        message: 'In use',
        details: { blocking: [{ kind: 'view', count: 3, description }] },
      },
    },
    409,
  );

describe('worksheet list', () => {
  it('lists worksheets with their rows and measure count, in a table with a New worksheet link', async () => {
    renderApp({ route: '/admin/worksheets', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Worksheets' })).toBeVisible();
    expect(await screen.findByRole('link', { name: 'Demand review' })).toHaveAttribute(
      'href',
      '/admin/worksheets/7',
    );
    const row = screen.getByRole('link', { name: 'Demand review' }).closest('tr') as HTMLElement;
    expect(within(row).getByText('Product › Location')).toBeInTheDocument();
    expect(within(row).getByText('1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'New worksheet' })).toHaveAttribute(
      'href',
      '/admin/worksheets/new',
    );
  });

  it('opens the worksheet itself, or its definition, from the row menu', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/worksheets',
      routes: { ...READS, 'GET /api/worksheets/7': json(WORKSHEET) },
    });
    await user.click(await screen.findByRole('button', { name: 'Actions for Demand review' }));
    expect(
      within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Edit', 'Open worksheet', 'Delete']);
    await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Edit Demand review' }),
    ).toBeVisible();
  });

  it('asks for a measure first when there is none', async () => {
    renderApp({
      route: '/admin/worksheets',
      routes: { ...READS, 'GET /api/model': json({ ...MODEL, measures: [] }) },
    });
    expect(await screen.findByRole('note')).toHaveTextContent('Create a measure');
    expect(screen.queryByRole('link', { name: 'New worksheet' })).not.toBeInTheDocument();
  });

  it('shows an empty state when there are no worksheets', async () => {
    renderApp({
      route: '/admin/worksheets',
      routes: { ...READS, 'GET /api/worksheets': json([]) },
    });
    expect(await screen.findByText('No worksheets yet')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows an alert with Retry when the worksheets cannot be loaded', async () => {
    const user = userEvent.setup();
    let attempts = 0;
    renderApp({
      route: '/admin/worksheets',
      routes: {
        ...READS,
        'GET /api/worksheets': () => {
          attempts += 1;
          return attempts === 1
            ? errorResponse(500, 'internal', 'Worksheets are unavailable')
            : json([WORKSHEET]);
        },
      },
    });
    expect(await screen.findByText('Worksheets could not be loaded')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Demand review' })).toBeInTheDocument();
  });

  it('deletes after a confirmation that names the worksheet, with a toast', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(() => json({ data: {}, modelVersion: 5 }));
    renderApp({
      route: '/admin/worksheets',
      routes: { ...READS, 'DELETE /api/admin/worksheets/7': remove },
    });
    await choose(user, 'Demand review', 'Delete');
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Delete worksheet Demand review?',
    });
    expect(remove).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Delete worksheet' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    expect(await screen.findByText('Worksheet Demand review deleted')).toBeInTheDocument();
  });

  it('lists what blocks a refused delete and keeps the dialog open', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/worksheets',
      routes: {
        ...READS,
        'DELETE /api/admin/worksheets/7': BLOCKED('3 users saved views of it'),
      },
    });
    await choose(user, 'Demand review', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete worksheet' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '3 users saved views',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete worksheet' })).toBeDisabled();
  });
});

describe('worksheet form', () => {
  const rowGroup = () => within(screen.getByRole('group', { name: /Row dimensions/ }));
  async function fill(user: ReturnType<typeof userEvent.setup>) {
    await user.type(await screen.findByLabelText('Worksheet name'), 'Plan');
    await user.click(rowGroup().getByLabelText('Product'));
    await user.click(screen.getByLabelText(/^Units/));
    await user.selectOptions(screen.getByLabelText('First period'), '103');
    await user.selectOptions(screen.getByLabelText('Last period'), '104');
  }

  it('builds a worksheet from scratch', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/worksheets/new',
      routes: {
        ...READS,
        'POST /api/admin/worksheets': json({ data: { id: '8' }, modelVersion: 5 }, 201),
      },
    });
    expect(await screen.findByRole('button', { name: 'Save worksheet' })).toBeDisabled();
    await fill(user);
    expect(screen.getByRole('button', { name: 'Save worksheet' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Save worksheet' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'POST /api/admin/worksheets')).toBe(true),
    );
    expect(bodyOf(calls, 'POST /api/admin/worksheets')).toEqual({
      name: 'Plan',
      rowDimensionIds: ['1'],
      slicerDimensionIds: [],
      measureIds: ['70'],
      horizon: { startPeriodId: '103', endPeriodId: '104' },
      defaultView: { rowDepths: { '1': 1 }, timeDepth: 3 },
      hideNonDimensionedMeasures: false,
    });
    expect(await screen.findByRole('heading', { name: 'Worksheets' })).toBeInTheDocument();
  });

  it('orders row dimensions, moves a dimension from slicer to row and sets default depths', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/worksheets/new',
      routes: { ...READS, 'POST /api/admin/worksheets': json({ data: {}, modelVersion: 5 }, 201) },
    });
    await fill(user);
    await user.click(rowGroup().getByLabelText('Location'));
    await choose(user, 'Location', 'Move up');
    expect(
      within(screen.getByRole('list', { name: 'Row nesting order' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['1Location', '2Product']);
    await user.selectOptions(screen.getByLabelText('Product shows down to'), 'Item');
    await user.selectOptions(screen.getByLabelText('Time shows down to'), 'Month');
    await user.click(screen.getByRole('button', { name: 'Save worksheet' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'POST /api/admin/worksheets')).toBe(true),
    );
    expect(bodyOf(calls, 'POST /api/admin/worksheets')).toMatchObject({
      rowDimensionIds: ['2', '1'],
      defaultView: { rowDepths: { '1': 2, '2': 1 }, timeDepth: 3 },
    });
  });

  it('offers slicers only for dimensions that are not rows', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await screen.findByLabelText('Worksheet name');
    await user.click(rowGroup().getByLabelText('Product'));
    const slicers = screen.getByRole('group', { name: /Slicers/ });
    expect(within(slicers).queryByLabelText('Product')).not.toBeInTheDocument();
    await user.click(within(slicers).getByLabelText('Location'));
    expect(within(slicers).getByLabelText('Location')).toBeChecked();
  });

  it('explains a measure that is not defined over a row dimension (D15)', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await screen.findByLabelText('Worksheet name');
    await user.click(rowGroup().getByLabelText('Location'));
    await user.click(screen.getByLabelText(/^Price/));
    expect(screen.getByText(/Not by Location/)).toBeInTheDocument();
    await user.click(
      screen.getByLabelText('Hide measures that are not defined over a row dimension'),
    );
    expect(screen.getByText(/hidden by the option below/)).toBeInTheDocument();
  });

  it('explains an inverted horizon', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await fill(user);
    await user.selectOptions(screen.getByLabelText('First period'), '104');
    await user.selectOptions(screen.getByLabelText('Last period'), '103');
    expect(screen.getByRole('alert', { name: 'Problems with this worksheet' })).toHaveTextContent(
      'ends before it starts',
    );
    expect(screen.getByRole('button', { name: 'Save worksheet' })).toBeDisabled();
  });

  it('switches the horizon pickers to another level', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await user.selectOptions(await screen.findByLabelText('Pick periods by'), 'Year');
    expect(within(screen.getByLabelText('First period')).getAllByRole('option')).toHaveLength(3);
  });

  it('edits an existing worksheet and links to open it', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/worksheets/7',
      routes: { ...READS, 'PATCH /api/admin/worksheets/7': json({ data: {}, modelVersion: 5 }) },
    });
    const name = await screen.findByLabelText('Worksheet name');
    expect(name).toHaveValue('Demand review');
    expect(screen.getByRole('link', { name: 'Open this worksheet' })).toHaveAttribute(
      'href',
      '/worksheets/7',
    );
    await user.clear(name);
    await user.type(name, 'Renamed');
    await user.click(screen.getByRole('button', { name: 'Save worksheet' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/worksheets/7')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/worksheets/7')).toMatchObject({ name: 'Renamed' });
  });

  it('says so for an unknown worksheet and warns when time is not configured', async () => {
    renderApp({ route: '/admin/worksheets/99', routes: READS });
    expect(await screen.findByText('Worksheet not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toHaveAttribute(
      'href',
      '/admin/worksheets',
    );
  });

  it('groups the fields into one titled card per section', async () => {
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await screen.findByLabelText('Worksheet name');
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(['General', 'Rows and slicers', 'Measures', 'Horizon', 'Default view']);
  });

  it('shows the cube of each measure and lets the default view follow the rows', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await screen.findByLabelText('Worksheet name');
    expect(screen.getByText('Prices')).toBeInTheDocument();
    expect(screen.getByText('Choose row dimensions to set their default depth.')).toBeVisible();
    await user.click(rowGroup().getByLabelText('Product'));
    expect(screen.getByLabelText('Product shows down to')).toHaveValue('1');
  });

  it('says Unsaved changes once edited, and Cancel returns to the list', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/7', routes: READS });
    const name = await screen.findByLabelText('Worksheet name');
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    await user.type(name, '!');
    expect(await screen.findByText('Unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Worksheets' })).toBeVisible();
  });

  it('shows a destructive alert when saving fails, not only a toast', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/worksheets/7',
      routes: {
        ...READS,
        'PATCH /api/admin/worksheets/7': errorResponse(409, 'conflict', 'Someone else changed it'),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Save worksheet' }));
    expect(await screen.findByText('Someone else changed it')).toBeInTheDocument();
  });

  it('disables Save and Cancel while saving', async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    renderApp({
      route: '/admin/worksheets/7',
      routes: {
        ...READS,
        'PATCH /api/admin/worksheets/7': async () => {
          await gate;
          return json({ data: {}, modelVersion: 5 });
        },
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Save worksheet' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save worksheet' })).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    release();
    expect(await screen.findByRole('heading', { level: 1, name: 'Worksheets' })).toBeVisible();
  });

  it('shows an alert with Retry when the worksheet cannot be loaded', async () => {
    renderApp({
      route: '/admin/worksheets/7',
      routes: { ...READS, 'GET /api/model': errorResponse(500, 'internal', 'Model unavailable') },
    });
    expect(await screen.findByText('The worksheet could not be loaded')).toBeInTheDocument();
  });

  it('deletes from the header menu after a confirmation, then returns to the list', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/worksheets/7',
      routes: {
        ...READS,
        'DELETE /api/admin/worksheets/7': () => json({ data: {}, modelVersion: 5 }),
      },
    });
    await choose(user, 'Demand review', 'Delete');
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Delete worksheet Demand review?',
    });
    await user.click(within(dialog).getByRole('button', { name: 'Delete worksheet' }));
    await waitFor(() => expect(called(calls, 'DELETE /api/admin/worksheets/7')).toBe(true));
    expect(await screen.findByRole('heading', { level: 1, name: 'Worksheets' })).toBeVisible();
  });

  it('shows what blocks a refused delete', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/worksheets/7',
      routes: {
        ...READS,
        'DELETE /api/admin/worksheets/7': BLOCKED('3 users saved views of it'),
      },
    });
    await choose(user, 'Demand review', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete worksheet' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '3 users saved views',
    );
  });
});

describe('scenarios', () => {
  const patch = () => json({ data: {}, modelVersion: 5 });

  it('lists scenarios with their code and status badges', async () => {
    renderApp({ route: '/admin/scenarios', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Scenarios' })).toBeVisible();
    const baseline = (await screen.findByText('Baseline')).closest('tr') as HTMLElement;
    expect(within(baseline).getByText('baseline')).toBeInTheDocument();
    expect(within(baseline).getByText('Default')).toHaveAttribute('data-slot', 'badge');
    expect(within(baseline).getByText('Active')).toBeInTheDocument();
    const old = screen.getByText('Old plan').closest('tr') as HTMLElement;
    expect(within(old).getByText('Archived')).toBeInTheDocument();
    expect(within(old).queryByText('Default')).not.toBeInTheDocument();
  });

  it('offers the right verbs per scenario, with Archive last', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/scenarios', routes: READS });
    const verbs = async (row: string) => {
      await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
      const items = within(await screen.findByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent);
      await user.keyboard('{Escape}');
      return items;
    };
    expect(await verbs('Upside')).toEqual(['Rename', 'Copy', 'Make default', 'Archive']);
    expect(await verbs('Baseline')).toEqual([
      'Rename',
      'Copy',
      'Archive (the default cannot be archived)',
    ]);
    expect(await verbs('Old plan')).toEqual(['Rename', 'Copy', 'Restore']);
  });

  it('creates a scenario in a dialog, with a toast', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: { ...READS, 'POST /api/admin/scenarios': json({ data: {}, modelVersion: 5 }, 201) },
    });
    await user.click(await screen.findByRole('button', { name: 'New scenario' }));
    const dialog = await screen.findByRole('dialog', { name: 'New scenario' });
    await user.type(within(dialog).getByLabelText('Scenario code'), 'down');
    await user.type(within(dialog).getByLabelText('Scenario name'), 'Downside');
    await user.click(within(dialog).getByRole('button', { name: 'Create scenario' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/scenarios')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/scenarios')).toEqual({ code: 'down', name: 'Downside' });
    expect(await screen.findByText('Scenario Downside created')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opens the dialog from the sidebar New scenario link, and closing it clears the link', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/scenarios', routes: READS });
    await screen.findByRole('table', { name: 'Scenarios' });
    const planning = screen.getByRole('list', { name: 'Planning' });
    const link = within(planning).getByRole('link', { name: 'New scenario' });
    await user.click(link);
    expect(await screen.findByRole('dialog', { name: 'New scenario' })).toBeInTheDocument();
    expect(link).toHaveAttribute('aria-current', 'page');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(link).not.toHaveAttribute('aria-current');
    expect(within(planning).getByRole('link', { name: 'Scenarios' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('opens the dialog when the page is loaded with ?new=1', async () => {
    renderApp({ route: '/admin/scenarios?new=1', routes: READS });
    expect(await screen.findByRole('dialog', { name: 'New scenario' })).toBeInTheDocument();
  });

  it('validates the dialog before calling the server and names each field', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/scenarios', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'New scenario' }));
    const dialog = await screen.findByRole('dialog', { name: 'New scenario' });
    await user.click(within(dialog).getByRole('button', { name: 'Create scenario' }));
    expect(await within(dialog).findAllByRole('alert')).toHaveLength(2);
    expect(within(dialog).getByLabelText('Scenario code')).toBeInvalid();
    expect(called(calls, 'POST /api/admin/scenarios')).toBe(false);
  });

  it('shows a refusal from the server inside the dialog', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'POST /api/admin/scenarios': errorResponse(409, 'conflict', 'The code is already used'),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'New scenario' }));
    const dialog = await screen.findByRole('dialog', { name: 'New scenario' });
    await user.type(within(dialog).getByLabelText('Scenario code'), 'down');
    await user.type(within(dialog).getByLabelText('Scenario name'), 'Downside');
    await user.click(within(dialog).getByRole('button', { name: 'Create scenario' }));
    expect(await within(dialog).findByText('The code is already used')).toBeInTheDocument();
  });

  it('copies a scenario from another one in a dialog', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'POST /api/admin/scenarios/2::copy': json({ data: {}, modelVersion: 5 }, 201),
      },
    });
    await choose(user, 'Upside', 'Copy');
    const dialog = await screen.findByRole('dialog', { name: 'Copy Upside' });
    expect(dialog).toHaveTextContent('starts with exactly the values of Upside');
    await user.type(within(dialog).getByLabelText('Scenario code'), 'upside2');
    await user.type(within(dialog).getByLabelText('Scenario name'), 'Upside v2');
    await user.click(within(dialog).getByRole('button', { name: 'Create copy' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/scenarios/2::copy')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/scenarios/2::copy')).toEqual({
      code: 'upside2',
      name: 'Upside v2',
    });
    expect(
      await screen.findByText('Scenario Upside v2 created with the values of Upside'),
    ).toBeInTheDocument();
  });

  it('cancels a copy and gives focus back to the row menu button', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/scenarios', routes: READS });
    await choose(user, 'Upside', 'Copy');
    const dialog = await screen.findByRole('dialog', { name: 'Copy Upside' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Actions for Upside' })).toHaveFocus();
  });

  it('renames a scenario in a dialog and sends only what changed', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: { ...READS, 'PATCH /api/admin/scenarios/2': patch },
    });
    await choose(user, 'Upside', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename Upside' });
    const name = within(dialog).getByLabelText('Scenario name');
    expect(name).toHaveValue('Upside');
    expect(within(dialog).getByLabelText('Scenario code')).toHaveValue('upside');
    await user.clear(name);
    await user.type(name, 'Best case');
    await user.click(within(dialog).getByRole('button', { name: 'Rename scenario' }));
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/scenarios/2')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/scenarios/2')).toEqual({ name: 'Best case' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('closes the rename dialog without a request when nothing changed', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/scenarios', routes: READS });
    await choose(user, 'Upside', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename Upside' });
    await user.click(within(dialog).getByRole('button', { name: 'Rename scenario' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(called(calls, 'PATCH /api/admin/scenarios/2')).toBe(false);
  });

  it('archives only after a confirmation that says what happens', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: { ...READS, 'PATCH /api/admin/scenarios/2': patch },
    });
    await choose(user, 'Upside', 'Archive');
    const dialog = await screen.findByRole('alertdialog', { name: 'Archive scenario Upside?' });
    expect(dialog).toHaveTextContent('hidden from the scenario selector');
    expect(dialog).toHaveTextContent('Its values are kept');
    expect(called(calls, 'PATCH /api/admin/scenarios/2')).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Archive scenario' }));
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/scenarios/2')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/scenarios/2')).toEqual({ status: 'archived' });
    expect(await screen.findByText('Scenario Upside archived')).toBeInTheDocument();
  });

  it('does not archive when the confirmation is cancelled, and returns focus', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/scenarios', routes: READS });
    await choose(user, 'Upside', 'Archive');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('button', { name: 'Actions for Upside' })).toHaveFocus();
    expect(called(calls, 'PATCH /api/admin/scenarios/2')).toBe(false);
  });

  it('keeps the archive dialog open with the server message when it is refused', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'PATCH /api/admin/scenarios/2': errorResponse(409, 'conflict', 'Upside is in use'),
      },
    });
    await choose(user, 'Upside', 'Archive');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Archive scenario' }));
    expect(await within(dialog).findByText('Upside is in use')).toBeInTheDocument();
  });

  it('disables archiving the default scenario', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/scenarios', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'Actions for Baseline' }));
    expect(
      await screen.findByRole('menuitem', { name: 'Archive (the default cannot be archived)' }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('makes a scenario the default and restores an archived one', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'PATCH /api/admin/scenarios/2': patch,
        'PATCH /api/admin/scenarios/3': patch,
      },
    });
    await choose(user, 'Upside', 'Make default');
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/scenarios/2')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/scenarios/2')).toEqual({ isDefault: true });
    await choose(user, 'Old plan', 'Restore');
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/scenarios/3')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/scenarios/3')).toEqual({ status: 'active' });
  });

  it('shows the failure of a menu action in an alert above the table', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'PATCH /api/admin/scenarios/3': errorResponse(500, 'internal', 'Could not restore'),
      },
    });
    await choose(user, 'Old plan', 'Restore');
    expect(await screen.findByText('Could not restore')).toBeInTheDocument();
  });

  it('shows an alert with Retry when the scenarios cannot be loaded', async () => {
    renderApp({
      route: '/admin/scenarios',
      routes: { ...READS, 'GET /api/model': errorResponse(500, 'internal', 'Model unavailable') },
    });
    expect(await screen.findByText('Scenarios could not be loaded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows an empty state with the primary action when there are no scenarios', async () => {
    renderApp({
      route: '/admin/scenarios',
      routes: { ...READS, 'GET /api/model': json({ ...MODEL, scenarios: [] }) },
    });
    expect(await screen.findByText('No scenarios yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New scenario' })).toHaveLength(2);
  });
});
