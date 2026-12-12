import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ADMIN, errorResponse, json, renderApp, PLANNER } from '../test_utils';

const DIMENSION = {
  id: '1',
  code: 'PRODUCT',
  name: 'Product',
  kind: 'standard',
  levels: [
    { id: '11', name: 'Category', depth: 0 },
    { id: '12', name: 'Item', depth: 1 },
  ],
};
const MODEL = {
  modelVersion: 4,
  dimensions: [
    DIMENSION,
    {
      id: '9',
      code: 'TIME',
      name: 'Time',
      kind: 'time',
      levels: [1, 2, 3, 4].map((n) => ({ id: `9${n}`, name: `L${n}`, depth: n - 1 })),
    },
  ],
  cubes: [],
  measures: [],
  timeConfiguration: null,
  scenarios: [],
};
// All(1) > Tools(2) > Hammer(4), Saw(5); All > Toys(3) > Ball(6)
const MEMBERS = {
  modelVersion: 4,
  dimensionId: '1',
  members: {
    ids: ['1', '2', '3', '4', '5', '6'],
    codes: ['ALL', 'TOOLS', 'TOYS', 'HAM', 'SAW', 'BALL'],
    names: ['All', 'Tools', 'Toys', 'Hammer', 'Saw', 'Ball'],
    parentIndex: [-1, 0, 0, 1, 1, 2],
    levelIndex: [0, 1, 1, 2, 2, 2],
    sortOrder: [0, 1, 2, 1, 2, 1],
    isLeaf: [false, false, false, true, true, true],
    attributes: { colour: [null, null, null, 'grey', null, null] },
  },
};
const SESSION = { 'GET /api/me': json(ADMIN) };
const READS = {
  ...SESSION,
  'GET /api/model': json(MODEL),
  'GET /api/dimensions/1/members': json(MEMBERS),
};
const MUTATED = json({ data: { id: '5' }, modelVersion: 5 });

describe('dimension list', () => {
  it('lists dimensions with their levels, flagging the time dimension', async () => {
    renderApp({ route: '/admin/dimensions', routes: READS });
    expect(await screen.findByRole('link', { name: 'Product' })).toHaveAttribute(
      'href',
      '/admin/dimensions/1',
    );
    expect(screen.getByText('Category › Item')).toBeInTheDocument();
    expect(
      within(screen.getByRole('main')).getByRole('link', { name: 'Time' }).closest('th'),
    ).toHaveTextContent('(time)');
  });

  it('is not available to planners', async () => {
    renderApp({
      route: '/admin/dimensions',
      routes: { 'GET /api/me': json(PLANNER), 'GET /api/worksheets': json([]) },
    });
    expect(
      await screen.findByRole('heading', { name: 'Administrator access required' }),
    ).toBeInTheDocument();
  });

  it('shows a retryable error when the model cannot be loaded', async () => {
    renderApp({
      route: '/admin/dimensions',
      routes: { ...SESSION, 'GET /api/model': errorResponse(500, 'internal_error', 'Boom') },
    });
    expect(
      await screen.findByRole('heading', { name: 'Dimensions could not be loaded' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('creates a dimension with levels and opens it', async () => {
    const user = userEvent.setup();
    const create = vi.fn(() => json({ data: { id: '1' }, modelVersion: 5 }, 201));
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'POST /api/admin/dimensions': create },
    });
    await screen.findByRole('link', { name: 'Product' });
    await user.type(screen.getByLabelText('Code'), 'REGION');
    await user.type(screen.getByLabelText('Name'), 'Region');
    await user.type(screen.getByLabelText('Level 1'), 'Country');
    await user.click(screen.getByRole('button', { name: 'Add level' }));
    await user.type(screen.getByLabelText('Level 2'), 'Store');
    await user.click(screen.getByRole('button', { name: 'Create dimension' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const [{ init }] = create.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({
      code: 'REGION',
      name: 'Region',
      levels: ['Country', 'Store'],
    });
    expect(await screen.findByRole('heading', { name: 'Product' })).toBeInTheDocument();
  });

  it('reports invalid input without calling the server', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/dimensions', routes: READS });
    await screen.findByRole('link', { name: 'Product' });
    await user.click(screen.getByRole('button', { name: 'Create dimension' }));
    expect(await screen.findByRole('alert', { name: 'Form problems' })).toBeInTheDocument();
  });
});

describe('dimension detail', () => {
  it('explains that the time dimension is generated', async () => {
    renderApp({ route: '/admin/dimensions/9', routes: READS });
    expect(await screen.findByRole('note')).toHaveTextContent(
      'generated from the time configuration',
    );
  });

  it('says so for an unknown dimension', async () => {
    renderApp({ route: '/admin/dimensions/77', routes: READS });
    expect(await screen.findByRole('heading', { name: 'Dimension not found' })).toBeInTheDocument();
  });

  it('adds a level at the leaf and renames one', async () => {
    const user = userEvent.setup();
    const add = vi.fn(() => json({ data: {}, modelVersion: 5 }, 201));
    const rename = vi.fn(() => MUTATED.clone());
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'POST /api/admin/dimensions/1/levels': add,
        'PATCH /api/admin/dimensions/1/levels/12': rename,
      },
    });
    const levels = await screen.findByRole('list', { name: 'Levels, top to leaf' });
    expect(within(levels).getAllByRole('listitem')).toHaveLength(2);
    await user.type(screen.getByLabelText('New leaf level'), 'Variant');
    await user.click(screen.getByRole('button', { name: 'Add level' }));
    await waitFor(() => expect(add).toHaveBeenCalled());
    await user.click(screen.getByRole('button', { name: 'Rename Item' }));
    const input = screen.getByLabelText('Name of level Item');
    await user.clear(input);
    await user.type(input, 'SKU');
    await user.click(screen.getByRole('button', { name: 'Save level' }));
    await waitFor(() => expect(rename).toHaveBeenCalled());
    expect(screen.getByRole('note', { name: '' })).toBeTruthy();
  });

  it('shows the blocking data when the server refuses a change (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'DELETE /api/admin/dimensions/1/levels/12': json(
          {
            error: {
              code: 'model_constraint',
              message: 'The level still has members',
              details: {
                blocking: [{ kind: 'member', count: 3, description: 'Item has 3 members' }],
              },
            },
          },
          409,
        ),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Delete Item' }));
    expect(await screen.findByText('The level still has members')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      'Item has 3 members',
    );
  });

  it('renames the dimension', async () => {
    const user = userEvent.setup();
    const update = vi.fn(() => MUTATED.clone());
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1': update },
    });
    const name = await screen.findByLabelText('Dimension name');
    await user.clear(name);
    await user.type(name, 'Products');
    await user.click(screen.getByRole('button', { name: 'Save details' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const [{ init }] = update.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ name: 'Products', code: 'PRODUCT' });
  });
});

describe('member tree', () => {
  async function openTree() {
    const user = userEvent.setup();
    const view = renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'PATCH /api/admin/dimensions/1/members/2': () => MUTATED.clone(),
        'PATCH /api/admin/dimensions/1/members/4': () => MUTATED.clone(),
        'POST /api/admin/dimensions/1/members': () => json({ data: {}, modelVersion: 5 }, 201),
        'DELETE /api/admin/dimensions/1/members/2?cascade=true': () => MUTATED.clone(),
      },
    });
    const tree = await screen.findByRole('tree', { name: 'Product members' });
    return { user, tree, ...view };
  }

  const bodyOf = (calls: Array<{ key: string; init: RequestInit }>, key: string) =>
    JSON.parse(String(calls.find((call) => call.key === key)?.init.body));

  it('shows the top level collapsed and expands and collapses', async () => {
    const { user, tree } = await openTree();
    expect(
      within(tree)
        .getAllByRole('treeitem')
        .map((item) => item.getAttribute('aria-level')),
    ).toEqual(['1', '1']);
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    expect(within(tree).getByText('Hammer')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Collapse Tools' }));
    expect(within(tree).queryByText('Hammer')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(within(tree).getByText('Ball')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(within(tree).queryByText('Ball')).not.toBeInTheDocument();
  });

  it('only renders the rows in the viewport for a large dimension', async () => {
    const count = 5000;
    const ids = ['1', ...Array.from({ length: count }, (_, i) => String(i + 2))];
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'GET /api/dimensions/1/members': json({
          modelVersion: 4,
          dimensionId: '1',
          members: {
            ids,
            codes: ids.map((id) => `C${id}`),
            names: ids.map((id) => `Member ${id}`),
            parentIndex: ids.map((_, i) => (i === 0 ? -1 : 0)),
            levelIndex: ids.map((_, i) => (i === 0 ? 0 : 1)),
            sortOrder: ids.map((_, i) => i),
            isLeaf: ids.map((_, i) => i > 0),
          },
        }),
      },
    });
    const tree = await screen.findByRole('tree', { name: 'Product members' });
    const rendered = within(tree).getAllByRole('treeitem').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(100);
    expect(tree).toHaveStyle({ height: `${count * 32}px` });
  });

  it('renames a member inline', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Select Tools' }));
    await user.click(screen.getByRole('button', { name: 'Rename Tools' }));
    const input = screen.getByLabelText('New name for Tools');
    await user.clear(input);
    await user.type(input, 'Hardware');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/dimensions/1/members/2')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/2')).toEqual({ name: 'Hardware' });
  });

  it('adds a member under the selection', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Select Tools' }));
    await user.click(screen.getByRole('button', { name: 'Add Item under Tools' }));
    await user.type(screen.getByLabelText('Member code'), 'DRILL');
    await user.type(screen.getByLabelText('Member name'), 'Drill');
    await user.click(screen.getByRole('button', { name: 'Create member' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'POST /api/admin/dimensions/1/members')).toBe(true),
    );
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/members')).toEqual({
      parentId: '2',
      code: 'DRILL',
      name: 'Drill',
    });
  });

  it('does not offer to add a child below the leaf level', async () => {
    const { user } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    await user.click(screen.getByRole('button', { name: 'Select Hammer' }));
    expect(screen.queryByRole('button', { name: /Add .* under Hammer/ })).not.toBeInTheDocument();
  });

  it('re-parents through the keyboard route, after a confirmation', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    await user.click(screen.getByRole('button', { name: 'Select Hammer' }));
    await user.click(screen.getByRole('button', { name: 'Move Hammer' }));
    await user.selectOptions(screen.getByLabelText('New parent'), 'All › Toys');
    await user.click(screen.getByRole('button', { name: 'Choose parent' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Move All › Tools › Hammer under All › Toys');
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm move' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/dimensions/1/members/4')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/4')).toEqual({ parentId: '3' });
  });

  it('re-parents by dragging onto another parent at the same level, and cancels', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    const hammer = screen.getByText('Hammer').closest('[role="treeitem"]') as HTMLElement;
    const toys = screen.getByText('Toys').closest('[role="treeitem"]') as HTMLElement;
    const data = new Map<string, string>();
    const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), effectAllowed: '' };
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.dragStart(hammer, { dataTransfer });
    fireEvent.dragOver(toys, { dataTransfer });
    fireEvent.drop(toys, { dataTransfer });
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('under All › Toys');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel move' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);
  });

  it('ignores a drop onto a parent at the wrong level', async () => {
    const { user } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    const hammer = screen.getByText('Hammer').closest('[role="treeitem"]') as HTMLElement;
    const saw = screen.getByText('Saw').closest('[role="treeitem"]') as HTMLElement;
    const { fireEvent } = await import('@testing-library/react');
    const dataTransfer = { setData: () => undefined, effectAllowed: '' };
    fireEvent.dragStart(hammer, { dataTransfer });
    fireEvent.drop(saw, { dataTransfer });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('deletes with cascade after confirmation and shows blocking data on refusal', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Select Tools' }));
    await user.click(screen.getByRole('button', { name: 'Delete Tools' }));
    await user.click(screen.getByLabelText(/Also delete its 2 descendants/));
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.key === 'DELETE /api/admin/dimensions/1/members/2?cascade=true'),
      ).toBe(true),
    );
  });

  it('shows the server blocking list when a member cannot be deleted', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'DELETE /api/admin/dimensions/1/members/3?cascade=false': json(
          {
            error: {
              code: 'model_constraint',
              message: 'Toys is in use',
              details: {
                blocking: [
                  { kind: 'value', count: 12400, description: 'Measure Demand has 12,400 values' },
                ],
              },
            },
          },
          409,
        ),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Select Toys' }));
    await user.click(screen.getByRole('button', { name: 'Delete Toys' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    expect(await screen.findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
  });

  it('edits attributes of the selected member', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    await user.click(screen.getByRole('button', { name: 'Select Hammer' }));
    const grid = screen.getByRole('region', { name: 'Attributes of Hammer' });
    expect(within(grid).getByLabelText('Value of colour')).toHaveValue('grey');
    await user.click(within(grid).getByRole('button', { name: 'Add attribute' }));
    const names = within(grid).getAllByLabelText('Attribute name');
    await user.type(names[1] as HTMLElement, 'weight');
    await user.selectOptions(within(grid).getByLabelText('Type of weight'), 'number');
    await user.type(within(grid).getByLabelText('Value of weight'), '2.5');
    await user.click(within(grid).getByRole('button', { name: 'Save attributes' }));
    await waitFor(() =>
      expect(calls.some((c) => c.key === 'PATCH /api/admin/dimensions/1/members/4')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/4')).toEqual({
      attributes: { colour: 'grey', weight: 2.5 },
    });
  });

  it('rejects an attribute without a name or with a bad number', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Select Toys' }));
    const grid = screen.getByRole('region', { name: 'Attributes of Toys' });
    await user.click(within(grid).getByRole('button', { name: 'Add attribute' }));
    await user.click(within(grid).getByRole('button', { name: 'Save attributes' }));
    expect(await within(grid).findByRole('alert')).toHaveTextContent('needs a name');
    await user.type(within(grid).getByLabelText('Attribute name'), 'size');
    await user.selectOptions(within(grid).getByLabelText('Type of size'), 'number');
    await user.type(within(grid).getByLabelText('Value of size'), 'big');
    await user.click(within(grid).getByRole('button', { name: 'Save attributes' }));
    expect(await within(grid).findByRole('alert')).toHaveTextContent('must be a number');
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);
  });
});

describe('CSV import', () => {
  const PENDING = { id: 'abc', type: 'members', status: 'running', report: null };

  it('uploads the file and shows the validation report with row numbers', async () => {
    const user = userEvent.setup();
    const statuses = [
      PENDING,
      {
        ...PENDING,
        status: 'failed',
        report: {
          type: 'members',
          ok: false,
          issues: [
            { file: 'members.csv', row: 7, column: 'parent_code', reason: 'unknown parent X' },
          ],
          totalIssues: 3,
          truncated: true,
          stats: { membersRead: 20 },
        },
      },
    ];
    const poll = vi.fn(() => json(statuses.shift() ?? statuses[0]));
    const put = vi.fn(() => new Response(null, { status: 202 }));
    const { calls } = renderApp({
      route: '/admin/dimensions/1',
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
    const file = new File(['dimension_code,code\n'], 'members.csv', { type: 'text/csv' });
    await user.upload(await screen.findByLabelText('Members CSV file'), file);
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(
      await screen.findByRole('table', { name: 'Import issues' }, { timeout: 5000 }),
    ).toHaveTextContent('unknown parent X');
    expect(screen.getByRole('table', { name: 'Import issues' })).toHaveTextContent('parent_code');
    expect(screen.getByText(/3 problems found; the first 1 are listed/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Import failed validation' })).toBeInTheDocument();
    const create = calls.find((c) => c.key === 'POST /api/admin/imports');
    expect(JSON.parse(String(create?.init.body))).toMatchObject({
      type: 'members',
      fileName: 'members.csv',
    });
    expect(put).toHaveBeenCalled();
  });

  it('reports a successful import with its counts', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'POST /api/admin/imports': json({ importId: 'abc', uploadUrl: '/up' }, 201),
        'PUT /up': new Response(null, { status: 202 }),
        'GET /api/admin/imports/abc': json({
          ...PENDING,
          status: 'succeeded',
          report: {
            type: 'members',
            ok: true,
            issues: [],
            totalIssues: 0,
            truncated: false,
            stats: { membersCreated: 5 },
          },
        }),
      },
    });
    await user.upload(
      await screen.findByLabelText('Members CSV file'),
      new File(['x'], 'm.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByRole('heading', { name: 'Import completed' })).toBeInTheDocument();
    expect(screen.getByText('membersCreated: 5')).toBeInTheDocument();
  });

  it('shows the server message when the upload cannot start', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'POST /api/admin/imports': errorResponse(413, 'too_large', 'The file is too large'),
      },
    });
    await user.upload(
      await screen.findByLabelText('Members CSV file'),
      new File(['x'], 'm.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The file is too large');
  });
});
