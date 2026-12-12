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
    modelVersion: 4,
    dimensions: [dim('1', 'Product'), dim('2', 'Location'), dim('9', 'Time', true)],
    cubes: [{ id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1', '2'] }],
    measures: [UNITS],
    timeConfiguration: null,
    scenarios: [],
    ...over,
  });
const READS = { 'GET /api/me': json(ADMIN), 'GET /api/model': model() };
const bodyOf = (calls: Array<{ key: string; init: RequestInit }>, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));

describe('measure list', () => {
  it('lists measures with cube, rule and formatted example', async () => {
    renderApp({ route: '/admin/measures', routes: READS });
    expect(await screen.findByRole('link', { name: 'Units' })).toHaveAttribute(
      'href',
      '/admin/measures/70',
    );
    const row = screen.getByRole('link', { name: 'Units' }).closest('tr') as HTMLElement;
    expect(row).toHaveTextContent('Sales');
    expect(row).toHaveTextContent('Sum');
    expect(row).toHaveTextContent('-1,235');
  });

  it('asks for a cube first when there is none', async () => {
    renderApp({
      route: '/admin/measures',
      routes: { ...READS, 'GET /api/model': model({ cubes: [], measures: [] }) },
    });
    expect(await screen.findByRole('note')).toHaveTextContent('Create a cube');
    expect(screen.queryByRole('link', { name: 'New measure' })).not.toBeInTheDocument();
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
    await user.click(screen.getByRole('button', { name: 'Move Time up' }));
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
    await user.click(screen.getByRole('button', { name: 'Move Time up' }));
    await user.click(screen.getByRole('button', { name: 'Reset to the default order' }));
    expect(
      screen.queryByRole('button', { name: 'Reset to the default order' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove override for Time' }));
    expect(screen.getByText(/No overrides/)).toBeInTheDocument();
  });

  it('restricts editing to chosen levels and sets the spread fallback', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/new',
      routes: { ...READS, 'POST /api/admin/measures': json({ data: {}, modelVersion: 5 }, 201) },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'FC');
    await user.type(screen.getByLabelText('Measure name'), 'Forecast');
    const product = screen.getByRole('group', { name: 'Product' });
    await user.click(within(product).getByLabelText('Item'));
    await user.click(screen.getByLabelText('Reject the edit'));
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'POST /api/admin/measures')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/measures')).toMatchObject({
      editableLevels: { '1': ['12'] },
      spreadFallback: 'reject',
    });
  });

  it('hides the editing settings when the measure is not editable', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/measures/new', routes: READS });
    await user.click(await screen.findByLabelText('Planners can edit this measure'));
    expect(screen.queryByLabelText('Spread equally')).not.toBeInTheDocument();
  });

  it('loads an existing measure and updates it, clearing removed restrictions', async () => {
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
    expect(body).toMatchObject({ name: 'Unit sales', editableLevels: null, validation: null });
  });

  it('says so for an unknown measure', async () => {
    renderApp({ route: '/admin/measures/999', routes: READS });
    expect(await screen.findByRole('heading', { name: 'Measure not found' })).toBeInTheDocument();
  });

  it('shows what blocks a refused change (D16) and what blocks a delete', async () => {
    const user = userEvent.setup();
    const refusal = json(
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
    renderApp({
      route: '/admin/measures/70',
      routes: {
        ...READS,
        'PATCH /api/admin/measures/70': refusal,
        'DELETE /api/admin/measures/70': refusal,
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Save measure' }));
    expect(await screen.findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
    await user.click(screen.getByRole('button', { name: 'Delete measure' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete measure' }));
    await waitFor(() =>
      expect(screen.getAllByRole('list', { name: 'Blocking data' })).toHaveLength(2),
    );
  });
});
