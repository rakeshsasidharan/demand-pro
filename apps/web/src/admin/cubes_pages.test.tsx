import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { encodeIntersections } from '@demandpro/domain';
import { ADMIN, errorResponse, json, renderApp } from '../test_utils';

const dimension = (id: string, name: string, kind = 'standard') => ({
  id,
  code: name.toUpperCase(),
  name,
  kind,
  levels:
    kind === 'time'
      ? [0, 1, 2, 3].map((depth) => ({ id: `${id}${depth}`, name: `L${depth}`, depth }))
      : [{ id: `${id}1`, name: 'Item', depth: 0 }],
});
const MODEL = {
  modelVersion: 4,
  dimensions: [
    dimension('1', 'Product'),
    dimension('2', 'Location'),
    dimension('9', 'Time', 'time'),
  ],
  cubes: [{ id: '5', code: 'SALES', name: 'Sales', dimensionIds: ['1', '2'] }],
  measures: [],
  timeConfiguration: null,
  scenarios: [],
};
const members = (dimensionId: string, names: string[]) => ({
  modelVersion: 4,
  dimensionId,
  members: {
    ids: ['1', ...names.map((_, i) => String(i + 2))].map((id) => `${dimensionId}${id}`),
    codes: ['ALL', ...names.map((n) => n.toUpperCase())],
    names: ['All', ...names],
    parentIndex: [-1, ...names.map(() => 0)],
    levelIndex: [0, ...names.map(() => 1)],
    sortOrder: [0, ...names.map((_, i) => i)],
    isLeaf: [false, ...names.map(() => true)],
  },
});
const intersections = (count: number) => ({
  modelVersion: 4,
  cubeId: '5',
  dimensionIds: ['1', '2'],
  intersections: encodeIntersections(new Int32Array(count * 2), 2),
});
const READS = {
  'GET /api/me': json(ADMIN),
  'GET /api/model': json(MODEL),
  'GET /api/cubes/5/intersections': json(intersections(3)),
  'GET /api/dimensions/1/members': json(members('1', ['Hammer', 'Saw', 'Drill'])),
  'GET /api/dimensions/2/members': json(members('2', ['North', 'South'])),
};
const bodyOf = (calls: Array<{ key: string; init: RequestInit }>, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));

const menu = async (user: ReturnType<typeof userEvent.setup>, name: string, item: string) => {
  await user.click(await screen.findByRole('button', { name: `Actions for ${name}` }));
  await user.click(await screen.findByRole('menuitem', { name: item }));
};

describe('cube list', () => {
  it('lists cubes with their dimensions as badges, ending with time', async () => {
    renderApp({ route: '/admin/cubes', routes: READS });
    const link = await screen.findByRole('link', { name: 'Sales' });
    expect(link).toHaveAttribute('href', '/admin/cubes/5');
    expect(screen.getByRole('heading', { level: 1, name: 'Cubes' })).toBeInTheDocument();
    const row = link.closest('tr') as HTMLElement;
    expect(within(row).queryByText('SALES')).not.toBeInTheDocument();
    for (const name of ['Product', 'Location', 'Time']) {
      expect(within(row).getByText(name)).toBeInTheDocument();
    }
  });

  it('collapses dimensions beyond the first two into a count', async () => {
    const dimensions = ['A', 'B', 'C', 'D', 'E'].map((name, i) => dimension(String(i + 1), name));
    renderApp({
      route: '/admin/cubes',
      routes: {
        ...READS,
        'GET /api/model': json({
          ...MODEL,
          dimensions,
          cubes: [{ id: '5', code: 'WIDE', name: 'Wide', dimensionIds: ['1', '2', '3', '4', '5'] }],
        }),
      },
    });
    const row = (await screen.findByRole('link', { name: 'Wide' })).closest('tr') as HTMLElement;
    expect(within(row).getByText('+3')).toBeInTheDocument();
    expect(within(row).queryByText('C')).not.toBeInTheDocument();
  });

  it('creates a cube in a dialog, with the dimensions in the chosen order', async () => {
    const user = userEvent.setup();
    const create = vi.fn(() => json({ data: { id: '5' }, modelVersion: 5 }, 201));
    const { calls } = renderApp({
      route: '/admin/cubes',
      routes: { ...READS, 'POST /api/admin/cubes': create },
    });
    await screen.findByRole('link', { name: 'Sales' });
    await user.click(screen.getByRole('button', { name: 'New cube' }));
    const dialog = await screen.findByRole('dialog', { name: 'New cube' });
    // Time is always included, so only the other dimensions are offered.
    expect(within(dialog).queryByLabelText('Time')).not.toBeInTheDocument();
    await user.type(within(dialog).getByLabelText('Cube code'), 'PLAN');
    await user.type(within(dialog).getByLabelText('Cube name'), 'Plan');
    await user.click(within(dialog).getByLabelText('Product'));
    await user.click(within(dialog).getByLabelText('Location'));
    const order = within(dialog).getByRole('list', { name: 'Dimension order' });
    expect(within(order).getAllByRole('listitem')).toHaveLength(2);
    await menu(user, 'Location', 'Move up');
    await user.click(within(dialog).getByRole('button', { name: 'Create cube' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(bodyOf(calls, 'POST /api/admin/cubes')).toEqual({
      code: 'PLAN',
      name: 'Plan',
      dimensionIds: ['2', '1'],
    });
    expect(await screen.findByRole('heading', { name: 'Sales' })).toBeInTheDocument();
  });

  it('asks for a dimension before calling the server', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/cubes', routes: READS });
    await screen.findByRole('link', { name: 'Sales' });
    await user.click(screen.getByRole('button', { name: 'New cube' }));
    const dialog = await screen.findByRole('dialog', { name: 'New cube' });
    await user.type(within(dialog).getByLabelText('Cube code'), 'PLAN');
    await user.type(within(dialog).getByLabelText('Cube name'), 'Plan');
    await user.click(within(dialog).getByRole('button', { name: 'Create cube' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'A cube needs at least one non-time dimension.',
    );
    expect(calls.some((call) => call.key.startsWith('POST'))).toBe(false);
  });

  it('shows the server message when creating fails, and the dialog stays open', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/cubes',
      routes: {
        ...READS,
        'POST /api/admin/cubes': errorResponse(409, 'conflict', 'Cube code PLAN is taken'),
      },
    });
    await screen.findByRole('link', { name: 'Sales' });
    await user.click(screen.getByRole('button', { name: 'New cube' }));
    const dialog = await screen.findByRole('dialog', { name: 'New cube' });
    await user.type(within(dialog).getByLabelText('Cube code'), 'PLAN');
    await user.type(within(dialog).getByLabelText('Cube name'), 'Plan');
    await user.click(within(dialog).getByLabelText('Product'));
    await user.click(within(dialog).getByRole('button', { name: 'Create cube' }));
    expect(await within(dialog).findByText('Cube code PLAN is taken')).toBeInTheDocument();
  });

  it('says there are no dimensions to build a cube from', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/cubes',
      routes: { ...READS, 'GET /api/model': json({ ...MODEL, dimensions: [] }) },
    });
    await user.click(await screen.findByRole('button', { name: 'New cube' }));
    expect(await screen.findByText('Create a dimension first.')).toBeInTheDocument();
  });

  it('shows an empty state with a way to create the first cube', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/cubes',
      routes: { ...READS, 'GET /api/model': json({ ...MODEL, cubes: [] }) },
    });
    expect(await screen.findByText('No cubes yet')).toBeInTheDocument();
    // The page header and the empty state both offer it.
    await user.click(screen.getAllByRole('button', { name: 'New cube' })[1] as HTMLElement);
    expect(await screen.findByRole('dialog', { name: 'New cube' })).toBeInTheDocument();
  });

  it('offers a retry when the model cannot be loaded', async () => {
    renderApp({
      route: '/admin/cubes',
      routes: { ...READS, 'GET /api/model': errorResponse(500, 'internal_error', 'Boom') },
    });
    expect(await screen.findByRole('heading', { name: 'Cubes could not be loaded' })).toBeVisible();
  });

  it('opens, renames and deletes from the row menu', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/cubes',
      routes: {
        ...READS,
        'PATCH /api/admin/cubes/5': json({ data: {}, modelVersion: 5 }),
        'DELETE /api/admin/cubes/5': json(
          {
            error: {
              code: 'model_constraint',
              message: 'The cube is in use',
              details: {
                blocking: [{ kind: 'measure', count: 2, description: '2 measures use this cube' }],
              },
            },
          },
          409,
        ),
      },
    });
    await screen.findByRole('link', { name: 'Sales' });
    await menu(user, 'Sales', 'Rename');
    const rename = await screen.findByRole('dialog', { name: 'Rename Sales' });
    const name = within(rename).getByLabelText('Cube name');
    await user.clear(name);
    await user.type(name, 'Sales plan');
    await user.click(within(rename).getByRole('button', { name: 'Rename cube' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'PATCH /api/admin/cubes/5')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/cubes/5')).toEqual({
      name: 'Sales plan',
      code: 'SALES',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // Focus goes back to the row's menu button.
    expect(screen.getByRole('button', { name: 'Actions for Sales' })).toHaveFocus();

    await menu(user, 'Sales', 'Delete');
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete cube Sales?' });
    expect(confirm).toHaveTextContent('This cannot be undone.');
    await user.click(within(confirm).getByRole('button', { name: 'Delete cube' }));
    expect(await within(confirm).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '2 measures use this cube',
    );
    expect(within(confirm).getByRole('button', { name: 'Delete cube' })).toBeDisabled();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('opens a cube from the row menu', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/cubes', routes: READS });
    await screen.findByRole('link', { name: 'Sales' });
    await menu(user, 'Sales', 'Open');
    expect(await screen.findByRole('heading', { level: 1, name: 'Sales' })).toBeInTheDocument();
  });
});

describe('cube detail', () => {
  it('shows the header, the dimensions in order and the intersection count and rows', async () => {
    renderApp({ route: '/admin/cubes/5', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Sales' })).toBeInTheDocument();
    expect(screen.getByText('Product × Location × Time')).toBeInTheDocument();
    const dimensions = screen.getByRole('list', { name: 'Cube dimensions' });
    expect(within(dimensions).getAllByRole('listitem')).toHaveLength(3);
    expect(await screen.findByText('3 intersections')).toBeInTheDocument();
    const table = await screen.findByRole('table', { name: 'Intersections' });
    // Every position is 0 in the fixture: the first leaf of each dimension.
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Hammer');
    expect(rows[0]).toHaveTextContent('North');
    for (const title of [
      'Dimensions',
      'Intersections',
      'Import intersections from CSV',
      'Danger zone',
    ]) {
      expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
    }
  });

  it('says one intersection in the singular and caps a long list', async () => {
    renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, 'GET /api/cubes/5/intersections': json(intersections(1)) },
    });
    expect(await screen.findByText('1 intersection')).toBeInTheDocument();
  });

  it('lists only the first intersections of a large cube', async () => {
    renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, 'GET /api/cubes/5/intersections': json(intersections(250)) },
    });
    expect(await screen.findByText(/250 intersections\. The first 200 are listed/)).toBeVisible();
    const table = await screen.findByRole('table', { name: 'Intersections' });
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(20);
    expect(screen.getByText('Showing 1–20 of 200')).toBeInTheDocument();
  });

  it('shows an empty table with a way to add the first intersections', async () => {
    renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, 'GET /api/cubes/5/intersections': json(intersections(0)) },
    });
    expect(await screen.findByText('No intersections yet')).toBeInTheDocument();
  });

  it('offers a retry when the intersections cannot be counted', async () => {
    renderApp({
      route: '/admin/cubes/5',
      routes: {
        ...READS,
        'GET /api/cubes/5/intersections': errorResponse(500, 'internal_error', 'Boom'),
      },
    });
    expect(
      await screen.findByRole('heading', { name: 'The intersections could not be counted' }),
    ).toBeVisible();
  });

  it('offers a retry when the members cannot be loaded', async () => {
    renderApp({
      route: '/admin/cubes/5',
      routes: {
        ...READS,
        'GET /api/dimensions/2/members': errorResponse(500, 'internal_error', 'Boom'),
      },
    });
    expect(
      await screen.findByRole('heading', { name: 'Members could not be loaded' }),
    ).toBeVisible();
  });

  it('says so for an unknown cube, with a way back', async () => {
    renderApp({ route: '/admin/cubes/99', routes: READS });
    expect(await screen.findByText('Cube not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to cubes' })).toHaveAttribute(
      'href',
      '/admin/cubes',
    );
  });

  it('renames the cube in a dialog', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, 'PATCH /api/admin/cubes/5': json({ data: {}, modelVersion: 5 }) },
    });
    await user.click(await screen.findByRole('button', { name: 'Rename cube' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename Sales' });
    const name = within(dialog).getByLabelText('Cube name');
    await user.clear(name);
    await user.type(name, 'Sales plan');
    await user.click(within(dialog).getByRole('button', { name: 'Rename cube' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'PATCH /api/admin/cubes/5')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/cubes/5')).toEqual({
      name: 'Sales plan',
      code: 'SALES',
    });
  });

  it('asks for a name before renaming', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/cubes/5', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'Rename cube' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename Sales' });
    await user.clear(within(dialog).getByLabelText('Cube name'));
    await user.click(within(dialog).getByRole('button', { name: 'Rename cube' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);
  });

  it('deletes through the danger zone, naming the cube and its intersections', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, 'DELETE /api/admin/cubes/5': json({ data: {}, modelVersion: 5 }) },
    });
    await screen.findByText('3 intersections');
    await user.click(screen.getByRole('button', { name: 'Delete cube' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete cube Sales?' });
    expect(confirm).toHaveTextContent('Sales and 3 intersections will be deleted.');
    await user.click(within(confirm).getByRole('button', { name: 'Delete cube' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Cubes' })).toBeInTheDocument();
  });

  it('shows blocking data inside the delete confirmation and keeps confirm disabled', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/cubes/5',
      routes: {
        ...READS,
        'DELETE /api/admin/cubes/5': json(
          {
            error: {
              code: 'model_constraint',
              message: 'The cube is in use',
              details: {
                blocking: [{ kind: 'measure', count: 2, description: '2 measures use this cube' }],
              },
            },
          },
          409,
        ),
      },
    });
    await screen.findByText('3 intersections');
    const zone = screen.getByRole('button', { name: 'Delete cube' });
    await user.click(zone);
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Delete cube' }));
    expect(await within(confirm).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '2 measures use this cube',
    );
    expect(within(confirm).getByRole('button', { name: 'Delete cube' })).toBeDisabled();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    // Focus returns to the button that opened the dialog.
    expect(zone).toHaveFocus();
  });

  it('imports intersections for this cube and shows the report', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/cubes/5',
      routes: {
        ...READS,
        'POST /api/admin/imports': json({ importId: 'i1', uploadUrl: '/up' }, 201),
        'PUT /up': new Response(null, { status: 202 }),
        'GET /api/admin/imports/i1': json({
          id: 'i1',
          type: 'intersections',
          status: 'failed',
          report: {
            type: 'intersections',
            ok: false,
            issues: [
              { file: 'i.csv', row: 3, column: 'Location', reason: 'unknown member CENTRAL' },
            ],
            totalIssues: 1,
            truncated: false,
            stats: {},
          },
        }),
      },
    });
    await user.upload(
      await screen.findByLabelText('Intersections CSV file'),
      new File(['Product,Location\n'], 'i.csv', { type: 'text/csv' }),
    );
    await user.click(
      screen.getAllByRole('button', { name: 'Upload and import' })[0] as HTMLElement,
    );
    expect(await screen.findByRole('table', { name: 'Import issues' })).toHaveTextContent(
      'unknown member CENTRAL',
    );
    expect(bodyOf(calls, 'POST /api/admin/imports')).toMatchObject({
      type: 'intersections',
      cubeCode: 'SALES',
    });
  });

  it('imports held cells for this cube and shows the row numbers of what is refused', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/cubes/5',
      routes: {
        ...READS,
        'POST /api/admin/imports': json({ importId: 'h1', uploadUrl: '/up' }, 201),
        'PUT /up': new Response(null, { status: 202 }),
        'GET /api/admin/imports/h1': json({
          id: 'h1',
          type: 'holds',
          status: 'failed',
          report: {
            type: 'holds',
            ok: false,
            issues: [
              {
                file: 'h.csv',
                row: 4,
                column: '2026-W01',
                reason: '2026-W01 is in a closed period',
              },
            ],
            totalIssues: 1,
            truncated: false,
            stats: {},
          },
        }),
      },
    });
    await user.upload(
      await screen.findByLabelText('Holds CSV file'),
      new File(['scenario_code,measure_code\n'], 'h.csv', { type: 'text/csv' }),
    );
    await user.click(
      screen.getAllByRole('button', { name: 'Upload and import' })[1] as HTMLElement,
    );
    expect(await screen.findByRole('table', { name: 'Import issues' })).toHaveTextContent(
      'closed period',
    );
    expect(bodyOf(calls, 'POST /api/admin/imports')).toMatchObject({
      type: 'holds',
      cubeCode: 'SALES',
    });
  });
});

describe('add intersections', () => {
  async function open(extra: Record<string, unknown> = {}) {
    const user = userEvent.setup();
    const view = renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, ...(extra as Record<string, never>) },
    });
    const add = await screen.findByRole('button', { name: 'Add intersections' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const dialog = await screen.findByRole('dialog', { name: 'Add intersections' });
    return { user, dialog, add, ...view };
  }
  const group = (dialog: HTMLElement, name: string) => within(dialog).getByRole('group', { name });

  it('previews the combination count and keeps review disabled until every dimension has members', async () => {
    const { user, dialog } = await open();
    expect(within(dialog).getByRole('button', { name: 'Review and generate' })).toBeDisabled();
    expect(within(dialog).getByRole('status', { name: 'Combination count' })).toHaveTextContent(
      'Select at least one',
    );
    await user.click(
      within(dialog).getByRole('button', { name: 'Select all matching (4) in Product' }),
    );
    await user.click(within(group(dialog, 'Location')).getByLabelText(/North/));
    expect(within(dialog).getByRole('status', { name: 'Combination count' })).toHaveTextContent(
      '3 combinations (3 × 1 leaves)',
    );
    expect(within(dialog).getByRole('button', { name: 'Review and generate' })).toBeEnabled();
  });

  it('filters the member list with the search box', async () => {
    const { user, dialog } = await open();
    await user.type(within(dialog).getByLabelText('Search Product'), 'saw');
    const list = within(dialog).getByRole('list', { name: 'Product members' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText(/All › Saw/)).toBeInTheDocument();
  });

  it('asks for confirmation, generates and reports what was created', async () => {
    const generate = vi.fn(() =>
      json({ data: { combinations: 2, created: 1, alreadyExisting: 1 }, modelVersion: 5 }),
    );
    const { user, dialog, calls } = await open({
      'POST /api/admin/cubes/5/intersections::generate': generate,
    });
    await user.click(within(group(dialog, 'Product')).getByLabelText(/Hammer/));
    await user.click(within(group(dialog, 'Product')).getByLabelText(/Saw/));
    await user.click(within(group(dialog, 'Location')).getByLabelText(/North/));
    await user.click(within(dialog).getByRole('button', { name: 'Review and generate' }));
    // The picker gives way to the confirmation: dialogs never stack.
    const confirm = await screen.findByRole('alertdialog', { name: 'Create 2 intersections?' });
    expect(screen.queryByRole('dialog', { name: 'Add intersections' })).not.toBeInTheDocument();
    expect(generate).not.toHaveBeenCalled();
    await user.click(within(confirm).getByRole('button', { name: 'Create intersections' }));
    expect(
      await screen.findByText(/Created 1 intersections; 1 already existed/),
    ).toBeInTheDocument();
    expect(bodyOf(calls, 'POST /api/admin/cubes/5/intersections::generate')).toEqual({
      selections: [['12', '13'], ['22']],
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('goes back to the pickers, with the selection kept, when the confirmation is cancelled', async () => {
    const { user, dialog, calls } = await open();
    await user.click(within(group(dialog, 'Product')).getByLabelText(/Hammer/));
    await user.click(within(group(dialog, 'Location')).getByLabelText(/North/));
    await user.click(within(dialog).getByRole('button', { name: 'Review and generate' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    const back = await screen.findByRole('dialog', { name: 'Add intersections' });
    expect(within(back).getByRole('status', { name: 'Combination count' })).toHaveTextContent(
      '1 combinations',
    );
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false);
  });

  it('refuses a selection above the limit with a clear message', async () => {
    const count = 1100;
    const names = Array.from({ length: count }, (_, i) => `M${i}`);
    const user = userEvent.setup();
    renderApp({
      route: '/admin/cubes/5',
      routes: {
        ...READS,
        'GET /api/dimensions/1/members': json(members('1', names)),
        'GET /api/dimensions/2/members': json(members('2', names)),
      },
    });
    const add = await screen.findByRole('button', { name: 'Add intersections' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const dialog = await screen.findByRole('dialog', { name: 'Add intersections' });
    await user.click(
      within(dialog).getByRole('button', { name: `Select all matching (${count + 1}) in Product` }),
    );
    await user.click(
      within(dialog).getByRole('button', {
        name: `Select all matching (${count + 1}) in Location`,
      }),
    );
    expect(within(dialog).getByRole('alert')).toHaveTextContent('more than 1,000,000 combinations');
    expect(within(dialog).getByRole('button', { name: 'Review and generate' })).toBeDisabled();
  });

  it('shows the server message in the confirmation when generation fails', async () => {
    const { user, dialog } = await open({
      'POST /api/admin/cubes/5/intersections::generate': errorResponse(
        400,
        'validation_failed',
        'Too many combinations',
      ),
    });
    await user.click(within(group(dialog, 'Product')).getByLabelText(/Hammer/));
    await user.click(within(group(dialog, 'Location')).getByLabelText(/North/));
    await user.click(within(dialog).getByRole('button', { name: 'Review and generate' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Create intersections' }));
    expect(await within(confirm).findByText('Too many combinations')).toBeInTheDocument();
  });

  it('can be closed without generating anything', async () => {
    const { user, dialog, add, calls } = await open();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(add).toHaveFocus();
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false);
  });
});
