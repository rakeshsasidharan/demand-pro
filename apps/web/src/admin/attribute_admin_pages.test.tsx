import { encodeIntersections } from '@demandpro/domain';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ADMIN, errorResponse, json, renderApp } from '../test_utils';
import {
  ATTRIBUTE_MODEL,
  ATTRIBUTE_WORKSHEET,
  SERVER_ITEMS,
  SITE_ITEMS,
  TIME_MEMBERS,
} from './attribute_admin_test_support';

/** The admin pages on an attribute-format model (UI spec §10.10, tech spec D27–D29). */

// jsdom has no layout; the main items virtualiser needs a size for its scroll element.
const OFFSETS = ['clientHeight', 'clientWidth'] as const;
const originals = OFFSETS.map((key) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, key));
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 480,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 1024,
  });
});
afterAll(() => {
  OFFSETS.forEach((key, index) => {
    const original = originals[index];
    if (original === undefined) {
      Reflect.deleteProperty(HTMLElement.prototype, key);
    } else {
      Object.defineProperty(HTMLElement.prototype, key, original);
    }
  });
});

type Calls = Array<{ key: string; init: RequestInit }>;
type User = ReturnType<typeof userEvent.setup>;

const READS = {
  'GET /api/me': json(ADMIN),
  'GET /api/model': json(ATTRIBUTE_MODEL),
  'GET /api/worksheets': json([ATTRIBUTE_WORKSHEET]),
  'GET /api/dimensions/1/members': json(SERVER_ITEMS),
  'GET /api/dimensions/2/members': json(SITE_ITEMS),
  'GET /api/dimensions/9/members': json(TIME_MEMBERS),
  'GET /api/aggregators': json({ aggregators: [] }),
};
/** A fresh success body per request: one shared Response cannot be cloned without limit. */
const mutated = () => json({ data: { id: '5' }, modelVersion: 13 });
const bodyOf = (calls: Calls, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));
const called = (calls: Calls, key: string) => calls.some((call) => call.key === key);
const BLOCKED = json(
  {
    error: {
      code: 'model_constraint',
      message: 'Vendor is in use',
      details: {
        blocking: [
          {
            kind: 'worksheet',
            count: 1,
            description: 'Worksheet Hardware demand groups by Vendor',
          },
        ],
      },
    },
  },
  409,
);

/** Opens a row's `⋯` menu and picks one of its verbs. */
async function choose(user: User, row: string, verb: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await user.click(await screen.findByRole('menuitem', { name: verb }));
}

/** The verbs in a row's menu, then closes it. */
async function verbsOf(user: User, row: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  const menu = await screen.findByRole('menu');
  const verbs = within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent);
  await user.keyboard('{Escape}');
  return verbs;
}

describe('attribute dimension list', () => {
  it('lists dimensions with their attributes, main item counts and kind', async () => {
    renderApp({ route: '/admin/dimensions', routes: READS });
    const server = (await screen.findByRole('link', { name: 'Server' })).closest(
      'tr',
    ) as HTMLElement;
    expect(screen.getByRole('link', { name: 'Server' })).toHaveAttribute(
      'href',
      '/admin/dimensions/1',
    );
    expect(server).toHaveTextContent('SERVER');
    expect(server).toHaveTextContent('2 attributes');
    expect(server).toHaveTextContent('Standard');
    await waitFor(() => expect(server).toHaveTextContent('3'));
    const table = screen.getByRole('table', { name: 'Dimensions' });
    const time = within(table).getByRole('link', { name: 'Time' }).closest('tr') as HTMLElement;
    expect(within(time).getByText('Time', { selector: '[data-slot="badge"]' })).toBeVisible();
  });

  it('offers Open, Rename and Delete, and only Open for the time dimension', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/dimensions', routes: READS });
    expect(await verbsOf(user, 'Server')).toEqual(['Open', 'Rename', 'Delete']);
    expect(await verbsOf(user, 'Time')).toEqual(['Open']);
  });

  it('creates a dimension with its main item name and opens it', async () => {
    const user = userEvent.setup();
    const create = vi.fn(() => json({ data: { id: '2' }, modelVersion: 13 }, 201));
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'POST /api/admin/dimensions': create },
    });
    await user.click(await screen.findByRole('button', { name: 'New dimension' }));
    const dialog = await screen.findByRole('dialog', { name: 'New dimension' });
    await user.type(within(dialog).getByLabelText('Code'), 'SITE');
    await user.type(within(dialog).getByLabelText('Name'), 'Site');
    await user.type(within(dialog).getByLabelText('Main item name'), 'Site');
    await user.click(within(dialog).getByRole('button', { name: 'Create dimension' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const [{ init }] = create.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({
      code: 'SITE',
      name: 'Site',
      mainItemName: 'Site',
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Site' })).toBeInTheDocument();
  });

  it('asks for every field before calling the server', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/dimensions', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'New dimension' }));
    const dialog = await screen.findByRole('dialog', { name: 'New dimension' });
    await user.click(within(dialog).getByRole('button', { name: 'Create dimension' }));
    expect(await within(dialog).findAllByText('Must not be empty.')).toHaveLength(3);
    expect(called(calls, 'POST /api/admin/dimensions')).toBe(false);
  });

  it('renames a dimension and its main item from the row menu', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1': mutated },
    });
    await choose(user, 'Server', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename Server' });
    const mainItem = within(dialog).getByLabelText('Main item name');
    expect(mainItem).toHaveValue('Server Type');
    await user.clear(mainItem);
    await user.type(mainItem, 'Server Model');
    await user.click(within(dialog).getByRole('button', { name: 'Rename dimension' }));
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/dimensions/1')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1')).toEqual({
      name: 'Server',
      mainItemName: 'Server Model',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('deletes after a confirmation naming its attributes and main items', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(mutated);
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1': remove },
    });
    await screen.findByRole('link', { name: 'Server' });
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Server' }).closest('tr')).toHaveTextContent('3'),
    );
    await choose(user, 'Server', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete dimension Server?' });
    expect(dialog).toHaveTextContent('Server, its 2 attributes and 3');
    await user.click(within(dialog).getByRole('button', { name: 'Delete dimension' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('shows a retryable error when the model cannot be loaded', async () => {
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'GET /api/model': errorResponse(500, 'internal_error', 'Boom') },
    });
    expect(
      await screen.findByRole('heading', { name: 'Dimensions could not be loaded' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows an empty state with the primary action when there are no dimensions', async () => {
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'GET /api/model': json({ ...ATTRIBUTE_MODEL, dimensions: [] }) },
    });
    expect(await screen.findByText('No dimensions yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New dimension' })).toHaveLength(2);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('keeps the delete dialog open with the blocking data when the server refuses (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1': BLOCKED },
    });
    await choose(user, 'Server', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete dimension' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      'Worksheet Hardware demand groups by Vendor',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete dimension' })).toBeDisabled();
  });
});

describe('a model that is not converted yet (tech spec §4.6)', () => {
  const TREE_MODEL = {
    modelVersion: 4,
    dimensions: [
      {
        id: '1',
        code: 'PRODUCT',
        name: 'Product',
        kind: 'standard',
        levels: [{ id: '11', name: 'Item', depth: 0 }],
      },
      {
        id: '9',
        code: 'TIME',
        name: 'Time',
        kind: 'time',
        levels: [1, 2, 3, 4].map((n) => ({ id: `9${n}`, name: `L${n}`, depth: n - 1 })),
      },
    ],
    cubes: [{ id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1'] }],
    measures: [
      {
        id: '70',
        code: 'UNITS',
        name: 'Units',
        cubeId: '5',
        displayOrder: 1,
        aggregation: { default: 'sum' },
        editable: true,
        spreadFallback: 'equal',
        numberFormat: {
          decimals: 0,
          thousandsSeparator: true,
          negativeStyle: 'minus',
          nullDisplay: '—',
        },
      },
    ],
    timeConfiguration: null,
    scenarios: [],
  };
  const TREE_WORKSHEET = {
    id: '7',
    name: 'Demand review',
    rowDimensionIds: ['1'],
    slicerDimensionIds: [],
    measureIds: ['70'],
    horizon: { startPeriodId: '103', endPeriodId: '104' },
    defaultView: { rowDepths: { '1': 1 }, timeDepth: 2 },
    hideNonDimensionedMeasures: false,
  };
  const TREE_READS = {
    ...READS,
    'GET /api/model': json(TREE_MODEL),
    'GET /api/worksheets': json([TREE_WORKSHEET]),
  };

  it.each([
    ['/admin/dimensions', 'Dimensions cannot open yet'],
    ['/admin/dimensions/1', 'This dimension cannot open yet'],
    ['/admin/cubes/5', 'This cube cannot open yet'],
    ['/admin/measures/70', 'This measure cannot open yet'],
    ['/admin/worksheets', 'Worksheets cannot open yet'],
    ['/admin/worksheets/7', 'This worksheet cannot open yet'],
  ])('%s asks for the conversion instead of showing tree pages', async (route, title) => {
    renderApp({ route, routes: TREE_READS });
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.getByText(/The model is still in the tree format/)).toBeInTheDocument();
  });
});

describe('attribute dimension detail', () => {
  it('heads the page with the name, code and counts and opens on the Attributes tab', async () => {
    renderApp({ route: '/admin/dimensions/1', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Server' })).toBeInTheDocument();
    expect(await screen.findByText('2 attributes · 3 main items')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Attributes', selected: true })).toBeInTheDocument();
  });

  it('lists the main item first, then the attributes by name with their value counts', async () => {
    renderApp({ route: '/admin/dimensions/1', routes: READS });
    const list = await screen.findByRole('list', { name: 'Attributes' });
    await waitFor(() => expect(list).toHaveTextContent('3 main items'));
    const rows = within(list).getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining('Server TypeMain item3 main items'),
      expect.stringContaining('FamilyFAMILY3 values'),
      expect.stringContaining('VendorVENDOR3 values'),
    ]);
  });

  it('shows the time dimension read-only with its levels and period counts', async () => {
    renderApp({ route: '/admin/dimensions/9', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Time' })).toBeInTheDocument();
    expect(screen.getByText('Generated from the time configuration')).toBeVisible();
    const levels = await screen.findByRole('list', { name: 'Time levels' });
    await waitFor(() => expect(levels).toHaveTextContent('Month2 periods'));
    expect(levels).toHaveTextContent('Year1 period');
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('says so for an unknown dimension', async () => {
    renderApp({ route: '/admin/dimensions/404', routes: READS });
    expect(await screen.findByText('Dimension not found')).toBeInTheDocument();
  });

  it('adds an attribute from the footer', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'POST /api/admin/dimensions/1/attributes': mutated },
    });
    const form = await screen.findByRole('form', { name: 'Add attribute' });
    await user.type(within(form).getByLabelText('New attribute code'), 'SOCKETS');
    await user.type(within(form).getByLabelText('New attribute name'), 'Sockets');
    await user.click(within(form).getByRole('button', { name: 'Add attribute' }));
    await waitFor(() =>
      expect(called(calls, 'POST /api/admin/dimensions/1/attributes')).toBe(true),
    );
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/attributes')).toEqual({
      code: 'SOCKETS',
      name: 'Sockets',
    });
    await waitFor(() => expect(within(form).getByLabelText('New attribute code')).toHaveValue(''));
  });

  it('asks for a code and a name before adding an attribute', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/dimensions/1', routes: READS });
    const form = await screen.findByRole('form', { name: 'Add attribute' });
    await user.click(within(form).getByRole('button', { name: 'Add attribute' }));
    expect(within(form).getByText('Enter a code and a name for the attribute.')).toBeVisible();
    expect(called(calls, 'POST /api/admin/dimensions/1/attributes')).toBe(false);
  });

  it('turns add off at the maximum number of attributes, and says why', async () => {
    const attributes = Array.from({ length: 50 }, (_, index) => ({
      id: String(1000 + index),
      dimensionId: '1',
      code: `A${index}`,
      name: `Attribute ${index}`,
    }));
    const full = {
      ...ATTRIBUTE_MODEL,
      dimensions: ATTRIBUTE_MODEL.dimensions.map((dimension) =>
        dimension.id === '1' ? { ...dimension, attributes } : dimension,
      ),
    };
    renderApp({ route: '/admin/dimensions/1', routes: { ...READS, 'GET /api/model': json(full) } });
    const form = await screen.findByRole('form', { name: 'Add attribute' });
    expect(within(form).getByRole('button', { name: 'Add attribute' })).toBeDisabled();
    expect(form).toHaveTextContent('A dimension can have at most 50 attributes.');
  });

  it('renames an attribute inline', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1/attributes/11': mutated },
    });
    await choose(user, 'Family', 'Rename');
    const input = await screen.findByLabelText('Name of Family');
    await user.clear(input);
    await user.type(input, 'CPU family{Enter}');
    await waitFor(() =>
      expect(called(calls, 'PATCH /api/admin/dimensions/1/attributes/11')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/attributes/11')).toEqual({
      name: 'CPU family',
    });
  });

  it('renames the main item inline through the dimension', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1': mutated },
    });
    await choose(user, 'Server Type', 'Rename');
    const input = await screen.findByLabelText('Name of Server Type');
    await user.clear(input);
    await user.type(input, 'Server Model{Enter}');
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/dimensions/1')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1')).toEqual({
      mainItemName: 'Server Model',
    });
  });

  it('cancels an inline rename with Esc', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/dimensions/1', routes: READS });
    await choose(user, 'Vendor', 'Rename');
    const input = await screen.findByLabelText('Name of Vendor');
    await user.type(input, 'x{Escape}');
    await waitFor(() => expect(screen.queryByLabelText('Name of Vendor')).toBeNull());
    expect(calls.some((call) => call.key.startsWith('PATCH'))).toBe(false);
  });

  it("opens an attribute's value list from Edit values", async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/dimensions/1', routes: READS });
    await choose(user, 'Vendor', 'Edit values');
    expect(await screen.findByRole('heading', { level: 1, name: 'Vendor values' })).toBeVisible();
    expect(await screen.findByRole('table', { name: 'Vendor values' })).toBeVisible();
  });

  it('deletes an attribute after a confirmation', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(mutated);
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1/attributes/12': remove },
    });
    await choose(user, 'Vendor', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete attribute Vendor?' });
    expect(dialog).toHaveTextContent('lose their Vendor value');
    await user.click(within(dialog).getByRole('button', { name: 'Delete attribute' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('names the worksheets that group by an attribute when the delete is refused (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1/attributes/12': BLOCKED },
    });
    await choose(user, 'Vendor', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete attribute' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      'Worksheet Hardware demand groups by Vendor',
    );
    expect(dialog).toHaveTextContent('Remove Vendor from these worksheets');
    expect(within(dialog).getByRole('button', { name: 'Delete attribute' })).toBeDisabled();
  });
});

describe('main items', () => {
  async function openMembers(extra: Record<string, unknown> = {}) {
    const user = userEvent.setup();
    const view = renderApp({
      route: '/admin/dimensions/1?tab=members',
      routes: { ...READS, ...(extra as Record<string, never>) },
    });
    const table = await screen.findByRole('table', { name: 'Server Type main items' });
    return { user, table, ...view };
  }

  it('lists every main item with a value picker per attribute', async () => {
    const { table } = await openMembers();
    const header = within(table)
      .getAllByRole('columnheader')
      .map((cell) => cell.textContent);
    expect(header).toEqual(['Code', 'Name', 'Family', 'Vendor', 'Actions']);
    expect(within(table).getAllByRole('row')).toHaveLength(4);
    expect(
      within(table).getByRole('combobox', { name: 'Family of GENOA-2S-96C' }),
    ).toHaveTextContent('Genoa');
    expect(
      within(table).getByRole('combobox', { name: 'Vendor of TURIN-2S-128C' }),
    ).toHaveTextContent('-');
    expect(screen.getByRole('status', { name: '' })).toHaveTextContent('3 main items');
  });

  it('searches by code or name', async () => {
    const { user, table } = await openMembers();
    await user.type(screen.getByLabelText('Search server type by code or name'), 'turin');
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    expect(screen.getByText('Showing 2 of 3')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Search server type by code or name'));
    await user.type(screen.getByLabelText('Search server type by code or name'), 'nothing');
    expect(await within(table).findByText(/No server type matches/)).toBeInTheDocument();
  });

  it('moves a main item to another value after a confirmation', async () => {
    const { user, table, calls } = await openMembers({
      'PATCH /api/admin/dimensions/1/members/101': mutated,
    });
    await user.click(within(table).getByRole('combobox', { name: 'Vendor of TURIN-1S-64C' }));
    await user.click(await screen.findByRole('option', { name: /Beta Systems/ }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Move TURIN-1S-64C from Altos Computing to Beta Systems?',
    });
    expect(called(calls, 'PATCH /api/admin/dimensions/1/members/101')).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Move TURIN-1S-64C' }));
    await waitFor(() =>
      expect(called(calls, 'PATCH /api/admin/dimensions/1/members/101')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/101')).toEqual({
      values: { '12': '122' },
    });
    expect(await screen.findByText('Value changed')).toBeInTheDocument();
  });

  it('does nothing when the current value is picked again', async () => {
    const { user, table } = await openMembers();
    await user.click(within(table).getByRole('combobox', { name: 'Family of GENOA-2S-96C' }));
    await user.click(await screen.findByRole('option', { name: /Genoa/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('filters a value list by description or code', async () => {
    const { user, table } = await openMembers();
    await user.click(within(table).getByRole('combobox', { name: 'Vendor of TURIN-1S-64C' }));
    await user.type(
      await screen.findByPlaceholderText('Search vendor by description or code'),
      'beta',
    );
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    expect(screen.getByRole('option')).toHaveTextContent('Beta SystemsBETA-SYSTEMS');
  });

  it('renames a main item in a dialog', async () => {
    const { user, calls } = await openMembers({
      'PATCH /api/admin/dimensions/1/members/102': mutated,
    });
    await choose(user, 'Genoa 2S 96-core', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename Genoa 2S 96-core' });
    const name = within(dialog).getByLabelText('Server Type name');
    await user.clear(name);
    await user.type(name, 'Genoa 2S 96c');
    await user.click(within(dialog).getByRole('button', { name: 'Rename Server Type' }));
    await waitFor(() =>
      expect(called(calls, 'PATCH /api/admin/dimensions/1/members/102')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/102')).toEqual({
      name: 'Genoa 2S 96c',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('deletes a main item after a confirmation', async () => {
    const remove = vi.fn(mutated);
    const { user } = await openMembers({ 'DELETE /api/admin/dimensions/1/members/103': remove });
    await choose(user, 'Turin 2S 128-core', 'Delete');
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Delete Server Type Turin 2S 128-core?',
    });
    await user.click(within(dialog).getByRole('button', { name: 'Delete Server Type' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    expect(await screen.findByText('Server Type deleted')).toBeInTheDocument();
  });

  it('adds a main item with picked values, sending only the values that are not blank', async () => {
    const { user, calls } = await openMembers({
      'POST /api/admin/dimensions/1/members': json({ data: { id: '104' }, modelVersion: 13 }, 201),
    });
    await user.click(screen.getByRole('button', { name: 'Add Server Type' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add Server Type' });
    await user.type(within(dialog).getByLabelText('Code'), 'GENOA-1S-48C');
    await user.type(within(dialog).getByLabelText('Name'), 'Genoa 1S 48-core');
    await user.click(within(dialog).getByRole('combobox', { name: 'Family' }));
    await user.click(await screen.findByRole('option', { name: /Genoa/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Add Server Type' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/dimensions/1/members')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/members')).toEqual({
      code: 'GENOA-1S-48C',
      name: 'Genoa 1S 48-core',
      values: { '11': '112' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows an empty state with the add action when there are no main items', async () => {
    const empty = {
      ...SERVER_ITEMS,
      ids: [],
      codes: [],
      names: [],
      sortOrder: [],
      attributes: SERVER_ITEMS.attributes.map((attribute) => ({
        ...attribute,
        valueIndex: encodeIntersections(new Int32Array(0), 1).data,
      })),
    };
    renderApp({
      route: '/admin/dimensions/1?tab=members',
      routes: { ...READS, 'GET /api/dimensions/1/members': json(empty) },
    });
    expect(await screen.findByText('No server type entries yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add Server Type' })).toHaveLength(2);
  });

  it('imports main items with the dimension code', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/dimensions/1?tab=import',
      routes: {
        ...READS,
        'POST /api/admin/imports': json(
          {
            data: {
              jobId: 'j1',
              uploadUrl: 'https://upload.test/j1',
              uploadHeaders: {},
            },
          },
          201,
        ),
        'PUT https://upload.test/j1': new Response(null, { status: 200 }),
        'POST /api/admin/imports/j1/start': json({ data: { jobId: 'j1' } }),
      },
    });
    expect(
      await screen.findByRole('heading', { name: 'Import Server Types from CSV' }),
    ).toBeInTheDocument();
    expect(screen.getByText('code, name, FAMILY, VENDOR')).toBeInTheDocument();
    await user.upload(
      screen.getByLabelText('Main items CSV file'),
      new File(['code,name\n'], 'items.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/imports')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/imports')).toMatchObject({
      type: 'items',
      dimensionCode: 'SERVER',
    });
  });

  it('says a value code must be in its attribute list, and reports each unknown code (#264)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1?tab=import',
      routes: {
        ...READS,
        'POST /api/admin/imports': json(
          { importId: 'j2', uploadUrl: '/api/admin/imports/j2/upload' },
          201,
        ),
        'PUT /api/admin/imports/j2/upload': new Response(null, { status: 202 }),
        'GET /api/admin/imports/j2': json({
          id: 'j2',
          type: 'items',
          status: 'failed',
          report: {
            type: 'items',
            ok: false,
            issues: [
              {
                file: 'items.csv',
                row: 4,
                column: 'VENDOR',
                reason:
                  'value NEW-CO is not in the list of attribute VENDOR: add it on its value page or import its value file first',
              },
            ],
            totalIssues: 1,
            truncated: false,
            stats: { itemsCreated: 0 },
          },
        }),
      },
    });
    expect(await screen.findByText(/must already be in the attribute.s list/)).toBeInTheDocument();
    await user.upload(
      screen.getByLabelText('Main items CSV file'),
      new File(['code,name,VENDOR\n'], 'items.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    const issues = await screen.findByRole('table', { name: 'Import issues' }, { timeout: 5000 });
    expect(issues).toHaveTextContent('VENDOR');
    expect(issues).toHaveTextContent('value NEW-CO is not in the list of attribute VENDOR');
    expect(within(issues).getByRole('cell', { name: '4' })).toBeInTheDocument();
  });
});

describe('the import panel', () => {
  const PENDING = { id: 'abc', type: 'items', status: 'running', report: null };
  const upload = async (user: User) => {
    await user.upload(
      await screen.findByLabelText('Main items CSV file'),
      new File(['code,name\n'], 'items.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
  };

  it('uploads the file, shows progress, then the validation report with row numbers', async () => {
    const user = userEvent.setup();
    const statuses = [
      PENDING,
      {
        ...PENDING,
        status: 'failed',
        report: {
          type: 'items',
          ok: false,
          issues: [{ file: 'items.csv', row: 7, column: 'code', reason: 'duplicate code X' }],
          totalIssues: 3,
          truncated: true,
          stats: { itemsRead: 20 },
        },
      },
    ];
    const poll = vi.fn(() => json(statuses.shift() ?? statuses[0]));
    const put = vi.fn(() => new Response(null, { status: 202 }));
    const { calls } = renderApp({
      route: '/admin/dimensions/1?tab=import',
      routes: {
        ...READS,
        'POST /api/admin/imports': json(
          { importId: 'abc', uploadUrl: '/api/admin/imports/abc/upload' },
          201,
        ),
        'PUT /api/admin/imports/abc/upload': put,
        'GET /api/admin/imports/abc': poll,
      },
    });
    await upload(user);
    expect(await screen.findByRole('progressbar', { name: 'Import progress' })).toBeInTheDocument();
    const issues = await screen.findByRole('table', { name: 'Import issues' }, { timeout: 5000 });
    expect(issues).toHaveTextContent('duplicate code X');
    expect(within(issues).getByRole('cell', { name: '7' })).toBeInTheDocument();
    expect(screen.getByText(/3 problems found; the first 1 are listed/)).toBeInTheDocument();
    expect(screen.getByText('Import failed validation')).toBeInTheDocument();
    expect(screen.getByLabelText('Import counts')).toHaveTextContent('Items read: 20');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(bodyOf(calls, 'POST /api/admin/imports')).toMatchObject({
      type: 'items',
      fileName: 'items.csv',
    });
    expect(put).toHaveBeenCalled();
  });

  it('reports a successful import with its counts', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1?tab=import',
      routes: {
        ...READS,
        'POST /api/admin/imports': json({ importId: 'abc', uploadUrl: '/up' }, 201),
        'PUT /up': new Response(null, { status: 202 }),
        'GET /api/admin/imports/abc': json({
          ...PENDING,
          status: 'succeeded',
          report: {
            type: 'items',
            ok: true,
            issues: [],
            totalIssues: 0,
            truncated: false,
            stats: { itemsCreated: 5 },
          },
        }),
      },
    });
    await upload(user);
    expect(await screen.findByText('Import completed')).toBeInTheDocument();
    expect(screen.getByLabelText('Import counts')).toHaveTextContent('Items created: 5');
    expect(screen.queryByRole('table', { name: 'Import issues' })).toBeNull();
  });

  it('shows the server message when the upload cannot start', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1?tab=import',
      routes: {
        ...READS,
        'POST /api/admin/imports': errorResponse(413, 'too_large', 'The file is too large'),
      },
    });
    await upload(user);
    expect(await screen.findByRole('alert')).toHaveTextContent('The file is too large');
  });
});

describe('attribute worksheet form', () => {
  const rowList = () => screen.getByRole('list', { name: 'Row attributes, outermost first' });
  const rowNames = () =>
    within(rowList())
      .getAllByRole('listitem')
      .map((item) => item.textContent);

  async function addRow(user: User, name: RegExp) {
    await user.click(screen.getByRole('button', { name: 'Add row attribute' }));
    await user.click(await screen.findByRole('option', { name }));
  }

  it('builds a worksheet from scratch with row attributes and a default view', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/worksheets/new',
      routes: {
        ...READS,
        'POST /api/admin/worksheets': json({ data: { id: '8' }, modelVersion: 13 }, 201),
      },
    });
    expect(await screen.findByRole('button', { name: 'Save worksheet' })).toBeDisabled();
    expect(screen.getByText('No row attributes yet')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Worksheet name'), 'Server plan');
    await user.click(screen.getByLabelText(/^Units/));
    await addRow(user, /^Family/);
    await addRow(user, /^Server Type/);
    expect(rowNames()).toEqual(['1FamilyServer', '2Server TypeServer']);
    await user.selectOptions(screen.getByLabelText('First period'), '902');
    await user.selectOptions(screen.getByLabelText('Last period'), '903');
    await user.selectOptions(screen.getByLabelText('Rows show down to'), 'Family');
    await user.selectOptions(screen.getByLabelText('Time shows down to'), 'Month');
    await user.click(screen.getByRole('button', { name: 'Save worksheet' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/worksheets')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/worksheets')).toEqual({
      name: 'Server plan',
      rows: [
        { dimensionId: '1', attributeId: '11' },
        { dimensionId: '1', attributeId: '10' },
      ],
      measureIds: ['70'],
      horizon: { startPeriodId: '902', endPeriodId: '903' },
      defaultView: { rowDepth: 1, timeDepth: 3 },
      hideNonDimensionedMeasures: false,
    });
    expect(await screen.findByRole('heading', { name: 'Worksheets' })).toBeInTheDocument();
  });

  it('offers only the attributes of the chosen measures’ cubes, grouped by dimension', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await user.click(await screen.findByLabelText(/^Price/));
    await user.click(screen.getByRole('button', { name: 'Add row attribute' }));
    const picker = await screen.findByRole('listbox');
    const options = within(picker)
      .getAllByRole('option')
      .map((option) => option.textContent);
    expect(options).toEqual(['Server TypeMain item', 'Family', 'Vendor']);
    expect(screen.queryByRole('option', { name: /Region/ })).toBeNull();
  });

  it('edits an existing worksheet: moves and removes rows, and saves with PATCH', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/worksheets/7',
      routes: { ...READS, 'PATCH /api/admin/worksheets/7': mutated },
    });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Edit Hardware demand' }),
    ).toBeInTheDocument();
    expect(rowNames()).toEqual(['1FamilyServer', '2VendorServer', '3Server TypeServer']);
    await choose(user, 'Vendor', 'Move up');
    expect(rowNames()).toEqual(['1VendorServer', '2FamilyServer', '3Server TypeServer']);
    await choose(user, 'Server Type', 'Remove');
    expect(rowNames()).toEqual(['1VendorServer', '2FamilyServer']);
    await user.click(screen.getByRole('button', { name: 'Save worksheet' }));
    await waitFor(() => expect(called(calls, 'PATCH /api/admin/worksheets/7')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/worksheets/7')).toMatchObject({
      rows: [
        { dimensionId: '1', attributeId: '12' },
        { dimensionId: '1', attributeId: '11' },
      ],
      defaultView: { rowDepth: 2, timeDepth: 3 },
    });
  });

  it('turns Add row attribute off at the maximum of ten rows', async () => {
    const attributes = Array.from({ length: 12 }, (_, index) => ({
      id: String(1000 + index),
      dimensionId: '1',
      code: `A${index}`,
      name: `Attribute ${String(index).padStart(2, '0')}`,
    }));
    const wide = {
      ...ATTRIBUTE_MODEL,
      dimensions: ATTRIBUTE_MODEL.dimensions.map((dimension) =>
        dimension.id === '1' ? { ...dimension, attributes } : dimension,
      ),
    };
    const worksheet = {
      ...ATTRIBUTE_WORKSHEET,
      rows: attributes.slice(0, 10).map((attribute) => ({
        dimensionId: '1',
        attributeId: attribute.id,
      })),
    };
    renderApp({
      route: '/admin/worksheets/7',
      routes: {
        ...READS,
        'GET /api/model': json(wide),
        'GET /api/worksheets': json([worksheet]),
      },
    });
    expect(await screen.findByRole('button', { name: 'Add row attribute' })).toBeDisabled();
    expect(screen.getByText('A worksheet has at most 10 row attributes.')).toBeInTheDocument();
  });

  it('explains when no chosen measure covers the row dimensions', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/worksheets/new', routes: READS });
    await user.click(await screen.findByLabelText(/^Units/));
    await addRow(user, /^Region/);
    await user.click(screen.getByLabelText(/^Units/));
    await user.click(screen.getByLabelText(/^Price/));
    expect(
      await screen.findByRole('alert', { name: 'Problems with this worksheet' }),
    ).toHaveTextContent("None of the chosen measures' cubes has Site");
    expect(screen.getByRole('button', { name: 'Save worksheet' })).toBeDisabled();
  });

  it('lists the row attributes of each worksheet on the list page', async () => {
    renderApp({ route: '/admin/worksheets', routes: READS });
    const row = (await screen.findByRole('link', { name: 'Hardware demand' })).closest(
      'tr',
    ) as HTMLElement;
    expect(row).toHaveTextContent('Family › Vendor › Server Type');
  });
});

describe('attribute measure form', () => {
  it('creates a measure without editable levels', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/measures/new',
      routes: {
        ...READS,
        'POST /api/admin/measures': json({ data: { id: '72' }, modelVersion: 13 }, 201),
      },
    });
    await user.type(await screen.findByLabelText('Measure code'), 'REV');
    await user.type(screen.getByLabelText('Measure name'), 'Revenue');
    expect(screen.queryByText(/Editable levels/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save measure' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/measures')).toBe(true));
    const body = bodyOf(calls, 'POST /api/admin/measures');
    expect(body).toMatchObject({ code: 'REV', name: 'Revenue', cubeId: '5', editable: true });
    expect(body).not.toHaveProperty('editableLevels');
  });
});

describe('cube detail on the attribute model', () => {
  const READS_CUBE = {
    ...READS,
    'GET /api/cubes/6/intersections': json({
      modelVersion: 12,
      cubeId: '6',
      dimensionIds: ['1'],
      intersections: encodeIntersections(new Int32Array(0), 1),
    }),
  };

  it('describes each dimension by its main item and attributes', async () => {
    renderApp({ route: '/admin/cubes/6', routes: READS_CUBE });
    const list = await screen.findByRole('list', { name: 'Cube dimensions' });
    expect(list).toHaveTextContent('Server Type · 2 attributes');
  });

  it('generates intersections over picked main items, expanding All to every main item', async () => {
    const user = userEvent.setup();
    const generate = vi.fn(() =>
      json({ data: { combinations: 3, created: 3, alreadyExisting: 0 }, modelVersion: 13 }),
    );
    const { calls } = renderApp({
      route: '/admin/cubes/6',
      routes: { ...READS_CUBE, 'POST /api/admin/cubes/6/intersections:generate': generate },
    });
    const add = await screen.findByRole('button', { name: 'Add intersections' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const dialog = await screen.findByRole('dialog', { name: 'Add intersections' });
    await user.click(
      within(dialog).getByRole('button', { name: 'Select all matching (4) in Server' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Review and generate' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Create intersections' }));
    await waitFor(() => expect(generate).toHaveBeenCalled());
    const [selection] = bodyOf(calls, 'POST /api/admin/cubes/6/intersections:generate')
      .selections as string[][];
    expect([...(selection ?? [])].sort()).toEqual(['101', '102', '103']);
  });
});
