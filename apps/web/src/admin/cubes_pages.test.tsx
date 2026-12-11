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

describe('cube list', () => {
  it('lists cubes with their dimensions and time', async () => {
    renderApp({ route: '/admin/cubes', routes: READS });
    expect(await screen.findByRole('link', { name: 'Sales' })).toHaveAttribute(
      'href',
      '/admin/cubes/5',
    );
    expect(screen.getByText('Product × Location × Time')).toBeInTheDocument();
  });

  it('only offers non-time dimensions and creates a cube in the chosen order', async () => {
    const user = userEvent.setup();
    const create = vi.fn(() => json({ data: { id: '5' }, modelVersion: 5 }, 201));
    const { calls } = renderApp({
      route: '/admin/cubes',
      routes: { ...READS, 'POST /api/admin/cubes': create },
    });
    await screen.findByRole('link', { name: 'Sales' });
    expect(screen.queryByLabelText('Time')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Cube code'), 'PLAN');
    await user.type(screen.getByLabelText('Cube name'), 'Plan');
    await user.click(screen.getByLabelText('Product'));
    await user.click(screen.getByLabelText('Location'));
    await user.click(screen.getByRole('button', { name: 'Move Location up' }));
    await user.click(screen.getByRole('button', { name: 'Create cube' }));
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
    renderApp({ route: '/admin/cubes', routes: READS });
    await screen.findByRole('link', { name: 'Sales' });
    await user.type(screen.getByLabelText('Cube code'), 'PLAN');
    await user.type(screen.getByLabelText('Cube name'), 'Plan');
    await user.click(screen.getByRole('button', { name: 'Create cube' }));
    expect(await screen.findByRole('alert', { name: 'Form problems' })).toHaveTextContent(
      'at least one non-time dimension',
    );
  });

  it('says so when there are no cubes', async () => {
    renderApp({
      route: '/admin/cubes',
      routes: { ...READS, 'GET /api/model': json({ ...MODEL, cubes: [] }) },
    });
    expect(await screen.findByText(/No cubes yet/)).toBeInTheDocument();
  });
});

describe('cube detail', () => {
  it('shows the intersection count', async () => {
    renderApp({ route: '/admin/cubes/5', routes: READS });
    expect(await screen.findByText('3')).toBeInTheDocument();
    expect(screen.getByText(/intersections$/)).toBeInTheDocument();
  });

  it('says so for an unknown cube', async () => {
    renderApp({ route: '/admin/cubes/99', routes: READS });
    expect(await screen.findByRole('heading', { name: 'Cube not found' })).toBeInTheDocument();
  });

  it('renames the cube and shows blocking data when delete is refused', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: '/admin/cubes/5',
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
    const name = await screen.findByLabelText('Cube name');
    await user.clear(name);
    await user.type(name, 'Sales plan');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(calls.some((c) => c.key === 'PATCH /api/admin/cubes/5')).toBe(true));
    expect(bodyOf(calls, 'PATCH /api/admin/cubes/5')).toEqual({
      name: 'Sales plan',
      code: 'SALES',
    });
    await user.click(screen.getByRole('button', { name: 'Delete cube' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete cube' }));
    expect(await screen.findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '2 measures use this cube',
    );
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
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByRole('table', { name: 'Import issues' })).toHaveTextContent(
      'unknown member CENTRAL',
    );
    expect(bodyOf(calls, 'POST /api/admin/imports')).toMatchObject({
      type: 'intersections',
      cubeCode: 'SALES',
    });
  });
});

describe('generate all combinations', () => {
  async function open(extra: Record<string, unknown> = {}) {
    const user = userEvent.setup();
    const view = renderApp({
      route: '/admin/cubes/5',
      routes: { ...READS, ...(extra as Record<string, never>) },
    });
    await screen.findByRole('heading', { name: 'Generate all combinations' });
    await screen.findByRole('group', { name: 'Product' });
    return { user, ...view };
  }

  it('previews the combination count and keeps generate disabled until every dimension has members', async () => {
    const { user } = await open();
    expect(screen.getByRole('button', { name: 'Review and generate' })).toBeDisabled();
    expect(screen.getByRole('status', { name: 'Combination count' })).toHaveTextContent(
      'Select at least one',
    );
    await user.click(screen.getByRole('button', { name: 'Select all matching (4) in Product' }));
    await user.click(
      within(screen.getByRole('group', { name: 'Location' })).getByLabelText(/North/),
    );
    expect(screen.getByRole('status', { name: 'Combination count' })).toHaveTextContent(
      '3 combinations (3 × 1 leaves)',
    );
    expect(screen.getByRole('button', { name: 'Review and generate' })).toBeEnabled();
  });

  it('filters the member list with the search box', async () => {
    const { user } = await open();
    await user.type(screen.getByLabelText('Search Product'), 'saw');
    const list = screen.getByRole('list', { name: 'Product members' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText(/All › Saw/)).toBeInTheDocument();
  });

  it('asks for confirmation, generates and reports what was created', async () => {
    const generate = vi.fn(() =>
      json({ data: { combinations: 2, created: 1, alreadyExisting: 1 }, modelVersion: 5 }),
    );
    const { user, calls } = await open({
      'POST /api/admin/cubes/5/intersections::generate': generate,
    });
    await user.click(
      within(screen.getByRole('group', { name: 'Product' })).getByLabelText(/Hammer/),
    );
    await user.click(within(screen.getByRole('group', { name: 'Product' })).getByLabelText(/Saw/));
    await user.click(
      within(screen.getByRole('group', { name: 'Location' })).getByLabelText(/North/),
    );
    await user.click(screen.getByRole('button', { name: 'Review and generate' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Create 2 intersections?');
    expect(generate).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm generate' }));
    expect(
      await screen.findByText(/Created 1 intersections; 1 already existed/),
    ).toBeInTheDocument();
    expect(bodyOf(calls, 'POST /api/admin/cubes/5/intersections::generate')).toEqual({
      selections: [['12', '13'], ['22']],
    });
  });

  it('can be cancelled at the confirmation', async () => {
    const { user, calls } = await open();
    await user.click(
      within(screen.getByRole('group', { name: 'Product' })).getByLabelText(/Hammer/),
    );
    await user.click(
      within(screen.getByRole('group', { name: 'Location' })).getByLabelText(/North/),
    );
    await user.click(screen.getByRole('button', { name: 'Review and generate' }));
    await user.click(screen.getByRole('button', { name: 'Cancel generate' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(calls.some((c) => c.key.startsWith('POST'))).toBe(false);
  });

  it('refuses a selection above the limit with a clear message', async () => {
    const count = 1100;
    const names = Array.from({ length: count }, (_, i) => `M${i}`);
    const { user } = await (async () => {
      const u = userEvent.setup();
      renderApp({
        route: '/admin/cubes/5',
        routes: {
          ...READS,
          'GET /api/dimensions/1/members': json(members('1', names)),
          'GET /api/dimensions/2/members': json(members('2', names)),
        },
      });
      await screen.findByRole('group', { name: 'Product' });
      return { user: u };
    })();
    await user.click(
      screen.getByRole('button', { name: `Select all matching (${count + 1}) in Product` }),
    );
    await user.click(
      screen.getByRole('button', { name: `Select all matching (${count + 1}) in Location` }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('more than 1,000,000 combinations');
    expect(screen.getByRole('button', { name: 'Review and generate' })).toBeDisabled();
  });

  it('shows the server message when generation fails', async () => {
    const { user } = await open({
      'POST /api/admin/cubes/5/intersections::generate': errorResponse(
        400,
        'validation_failed',
        'Too many combinations',
      ),
    });
    await user.click(
      within(screen.getByRole('group', { name: 'Product' })).getByLabelText(/Hammer/),
    );
    await user.click(
      within(screen.getByRole('group', { name: 'Location' })).getByLabelText(/North/),
    );
    await user.click(screen.getByRole('button', { name: 'Review and generate' }));
    await user.click(screen.getByRole('button', { name: 'Confirm generate' }));
    expect(await screen.findByText('Too many combinations')).toBeInTheDocument();
  });
});
