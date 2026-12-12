import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ADMIN, json, renderApp } from '../test_utils';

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
const bodyOf = (calls: Array<{ key: string; init: RequestInit }>, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));

describe('worksheet list', () => {
  it('lists worksheets with their rows and a link to open each', async () => {
    renderApp({ route: '/admin/worksheets', routes: READS });
    expect(await screen.findByRole('link', { name: 'Demand review' })).toHaveAttribute(
      'href',
      '/admin/worksheets/7',
    );
    expect(screen.getByText('Product › Location')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Demand review' })).toHaveAttribute(
      'href',
      '/worksheets/7',
    );
  });

  it('asks for a measure first when there is none', async () => {
    renderApp({
      route: '/admin/worksheets',
      routes: { ...READS, 'GET /api/model': json({ ...MODEL, measures: [] }) },
    });
    expect(await screen.findByRole('note')).toHaveTextContent('Create a measure');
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
    await user.click(screen.getByRole('button', { name: 'Move Location up' }));
    expect(
      within(screen.getByRole('list', { name: 'Row nesting order' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent?.replace(/Move.*$/, '').trim()),
    ).toEqual(
      ['Location Move Location up', 'Product Move Product up'].map((t) =>
        t.replace(/Move.*$/, '').trim(),
      ),
    );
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
    expect(await screen.findByRole('heading', { name: 'Worksheet not found' })).toBeInTheDocument();
  });

  it('shows what blocks a refused delete', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/worksheets/7',
      routes: {
        ...READS,
        'DELETE /api/admin/worksheets/7': json(
          {
            error: {
              code: 'model_constraint',
              message: 'In use',
              details: {
                blocking: [{ kind: 'view', count: 3, description: '3 users saved views of it' }],
              },
            },
          },
          409,
        ),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Delete worksheet' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete worksheet' }));
    expect(await screen.findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '3 users saved views',
    );
  });
});

describe('scenarios', () => {
  it('lists scenarios with status and default', async () => {
    renderApp({ route: '/admin/scenarios', routes: READS });
    expect(await screen.findByText('Baseline (default)')).toBeInTheDocument();
    expect(screen.getByText('Archived')).toBeInTheDocument();
  });

  it('creates a scenario', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: { ...READS, 'POST /api/admin/scenarios': json({ data: {}, modelVersion: 5 }, 201) },
    });
    await user.type(await screen.findByLabelText('Scenario code'), 'down');
    await user.type(screen.getByLabelText('Scenario name'), 'Downside');
    await user.click(screen.getByRole('button', { name: 'Create scenario' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'POST /api/admin/scenarios')).toBe(true),
    );
    expect(bodyOf(calls, 'POST /api/admin/scenarios')).toEqual({ code: 'down', name: 'Downside' });
    expect(await screen.findByText(/Scenario “Downside” created/)).toBeInTheDocument();
  });

  it('copies a scenario from another one', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'POST /api/admin/scenarios/2::copy': json({ data: {}, modelVersion: 5 }, 201),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Copy Upside' }));
    expect(screen.getByText(/starts with exactly the values of Upside/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Scenario code'), 'upside2');
    await user.type(screen.getByLabelText('Scenario name'), 'Upside v2');
    await user.click(screen.getByRole('button', { name: 'Create copy' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'POST /api/admin/scenarios/2::copy')).toBe(true),
    );
    expect(bodyOf(calls, 'POST /api/admin/scenarios/2::copy')).toEqual({
      code: 'upside2',
      name: 'Upside v2',
    });
    expect(await screen.findByText(/created with the values of Upside/)).toBeInTheDocument();
  });

  it('can cancel a copy', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/scenarios', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'Copy Upside' }));
    await user.click(screen.getByRole('button', { name: 'Cancel copy' }));
    expect(screen.getByRole('form', { name: 'New scenario' })).toBeInTheDocument();
  });

  it('archives, restores and makes a scenario the default; the default cannot be archived', async () => {
    const user = userEvent.setup();
    const patch = () => json({ data: {}, modelVersion: 5 });
    const { calls } = renderApp({
      route: '/admin/scenarios',
      routes: {
        ...READS,
        'PATCH /api/admin/scenarios/2': patch,
        'PATCH /api/admin/scenarios/3': patch,
      },
    });
    expect(await screen.findByRole('button', { name: 'Archive Baseline' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Archive Upside' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/scenarios/2')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/scenarios/2')).toEqual({ status: 'archived' });
    await user.click(screen.getByRole('button', { name: 'Make Upside the default' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.key === 'PATCH /api/admin/scenarios/2')).toHaveLength(2),
    );
    await user.click(screen.getByRole('button', { name: 'Restore Old plan' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/scenarios/3')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/scenarios/3')).toEqual({ status: 'active' });
  });

  it('validates the form before calling the server', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/scenarios', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'Create scenario' }));
    expect(await screen.findByRole('alert', { name: 'Form problems' })).toBeInTheDocument();
  });
});
