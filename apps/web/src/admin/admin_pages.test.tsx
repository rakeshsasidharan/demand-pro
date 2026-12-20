import { fireEvent, screen, waitFor, within } from '@testing-library/react';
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
/** A fresh success body per request: one shared Response cannot be cloned without limit. */
const mutated = () => json({ data: { id: '5' }, modelVersion: 5 });
const BLOCKED = (message: string, description: string) =>
  json(
    {
      error: {
        code: 'model_constraint',
        message,
        details: { blocking: [{ kind: 'member', count: 3, description }] },
      },
    },
    409,
  );

type Calls = Array<{ key: string; init: RequestInit }>;
const bodyOf = (calls: Calls, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));
const called = (calls: Calls, key: string) => calls.some((call) => call.key === key);

/** Opens a row's `⋯` menu and picks one of its verbs. */
async function choose(user: ReturnType<typeof userEvent.setup>, row: string, verb: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await user.click(await screen.findByRole('menuitem', { name: verb }));
}

/** The verbs in a row's menu, then closes it. */
async function verbsOf(user: ReturnType<typeof userEvent.setup>, row: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  const menu = await screen.findByRole('menu');
  const verbs = within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent);
  await user.keyboard('{Escape}');
  return verbs;
}

describe('dimension list', () => {
  it('lists dimensions with their code, levels and kind', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/dimensions', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Dimensions' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Product' })).toHaveAttribute(
      'href',
      '/admin/dimensions/1',
    );
    const product = screen.getByRole('link', { name: 'Product' }).closest('tr') as HTMLElement;
    expect(within(product).getByText('PRODUCT')).toBeInTheDocument();
    expect(within(product).getByText('2 levels')).toBeInTheDocument();
    expect(within(product).getByText('Standard')).toBeInTheDocument();
    const time = within(screen.getByRole('table', { name: 'Dimensions' }))
      .getByRole('link', { name: 'Time' })
      .closest('tr') as HTMLElement;
    expect(within(time).getAllByText('Time')).toHaveLength(2);
    await user.hover(within(product).getByText('2 levels'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Category › Item');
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

  it('shows an empty state with the primary action when there are no dimensions', async () => {
    renderApp({
      route: '/admin/dimensions',
      routes: { ...SESSION, 'GET /api/model': json({ ...MODEL, dimensions: [] }) },
    });
    expect(await screen.findByText('No dimensions yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New dimension' })).toHaveLength(2);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('creates a dimension with levels in a dialog and opens it', async () => {
    const user = userEvent.setup();
    const create = vi.fn(() => json({ data: { id: '1' }, modelVersion: 5 }, 201));
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'POST /api/admin/dimensions': create },
    });
    await user.click(await screen.findByRole('button', { name: 'New dimension' }));
    const dialog = await screen.findByRole('dialog', { name: 'New dimension' });
    await user.type(within(dialog).getByLabelText('Code'), 'REGION');
    await user.type(within(dialog).getByLabelText('Name'), 'Region');
    await user.type(within(dialog).getByLabelText('Level 1'), 'Country');
    await user.click(within(dialog).getByRole('button', { name: 'Add level' }));
    await user.type(within(dialog).getByLabelText('Level 2'), 'Store');
    await user.click(within(dialog).getByRole('button', { name: 'Create dimension' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    const [{ init }] = create.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({
      code: 'REGION',
      name: 'Region',
      levels: ['Country', 'Store'],
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Product' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows each problem under its field without calling the server', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/dimensions', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'New dimension' }));
    const dialog = await screen.findByRole('dialog', { name: 'New dimension' });
    await user.click(within(dialog).getByRole('button', { name: 'Create dimension' }));
    expect(await within(dialog).findAllByText('Must not be empty.')).toHaveLength(3);
    expect(within(dialog).getByLabelText('Code')).toHaveAttribute('aria-invalid', 'true');

    await user.type(within(dialog).getByLabelText('Level 1'), 'Store');
    await user.click(within(dialog).getByRole('button', { name: 'Add level' }));
    await user.type(within(dialog).getByLabelText('Level 2'), 'store');
    await user.click(within(dialog).getByRole('button', { name: 'Create dimension' }));
    expect(await within(dialog).findByText('"store" is listed more than once.')).toBeVisible();
    expect(called(calls, 'POST /api/admin/dimensions')).toBe(false);
  });

  it('removes a level row, but never the last one', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/dimensions', routes: READS });
    await user.click(await screen.findByRole('button', { name: 'New dimension' }));
    const dialog = await screen.findByRole('dialog', { name: 'New dimension' });
    expect(within(dialog).getByRole('button', { name: 'Remove level 1' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Add level' }));
    await user.click(within(dialog).getByRole('button', { name: 'Remove level 2' }));
    expect(within(dialog).queryByLabelText('Level 2')).toBeNull();
  });

  it('offers Open, Rename and Delete, and only Open for the generated time dimension', async () => {
    const user = userEvent.setup();
    renderApp({ route: '/admin/dimensions', routes: READS });
    expect(await verbsOf(user, 'Product')).toEqual(['Open', 'Rename', 'Delete']);
    expect(await verbsOf(user, 'Time')).toEqual(['Open']);
  });

  it('renames from the row menu and gives focus back to the menu button', async () => {
    const user = userEvent.setup();
    const update = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1': update },
    });
    await choose(user, 'Product', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename Product' });
    const name = within(dialog).getByLabelText('Dimension name');
    await user.clear(name);
    await user.type(name, 'Products');
    await user.click(within(dialog).getByRole('button', { name: 'Rename dimension' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const [{ init }] = update.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ name: 'Products', code: 'PRODUCT' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Product' })).toHaveFocus(),
    );
  });

  it('deletes after a confirmation that names the consequence, with a toast', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1': remove },
    });
    await choose(user, 'Product', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete dimension Product?' });
    expect(dialog).toHaveTextContent('Product, its 2 levels and its members will be deleted.');
    expect(remove).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Delete dimension' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    expect(await screen.findByText('Dimension Product deleted')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('keeps the delete dialog open with the blocking data when the server refuses (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions',
      routes: {
        ...READS,
        'DELETE /api/admin/dimensions/1': BLOCKED('Product is in use', 'Cube Sales uses Product'),
      },
    });
    await choose(user, 'Product', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete dimension' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      'Cube Sales uses Product',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete dimension' })).toBeDisabled();
  });
});

describe('dimension detail', () => {
  it('heads the page with the name, code and counts, and opens on the Levels tab', async () => {
    renderApp({ route: '/admin/dimensions/1', routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Product' })).toBeVisible();
    expect(screen.getByText('PRODUCT')).toBeInTheDocument();
    expect(await screen.findByText('2 levels · 5 members')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Levels' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Members' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Import' })).toBeInTheDocument();
  });

  it('opens the tab named in the address', async () => {
    renderApp({ route: '/admin/dimensions/1?tab=import', routes: READS });
    expect(await screen.findByRole('tab', { name: 'Import' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByLabelText('Members CSV file')).toBeInTheDocument();
  });

  it('shows the time dimension read-only, with a note on where it comes from', async () => {
    renderApp({ route: '/admin/dimensions/9?tab=members', routes: READS });
    expect(await screen.findByRole('note')).toHaveTextContent(
      'Generated from the time configuration',
    );
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Levels']);
    const levels = screen.getByRole('list', { name: 'Levels, top to leaf' });
    expect(within(levels).getAllByRole('listitem')).toHaveLength(4);
    expect(screen.queryByRole('button', { name: /^Actions for/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add level/ })).toBeNull();
  });

  it('says so for an unknown dimension, with a way back', async () => {
    renderApp({ route: '/admin/dimensions/77', routes: READS });
    expect(await screen.findByText('Dimension not found')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to dimensions' })).toHaveAttribute(
      'href',
      '/admin/dimensions',
    );
  });

  it('renames the dimension from the header menu', async () => {
    const user = userEvent.setup();
    const update = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1': update },
    });
    await choose(user, 'Product', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename Product' });
    const code = within(dialog).getByLabelText('Dimension code');
    await user.clear(code);
    await user.type(code, 'PROD');
    await user.click(within(dialog).getByRole('button', { name: 'Rename dimension' }));
    await waitFor(() => expect(update).toHaveBeenCalled());
    const [{ init }] = update.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ name: 'Product', code: 'PROD' });
  });

  it('deletes the dimension with its member count in the warning and goes back to the list', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1': () => mutated() },
    });
    await screen.findByText('2 levels · 5 members');
    await choose(user, 'Product', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete dimension Product?' });
    expect(dialog).toHaveTextContent('Product, its 2 levels and 5 members will be deleted.');
    await user.click(within(dialog).getByRole('button', { name: 'Delete dimension' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Dimensions' })).toBeVisible();
  });
});

describe('levels', () => {
  it('lists the levels top to leaf with their member counts and a Leaf badge', async () => {
    renderApp({ route: '/admin/dimensions/1', routes: READS });
    await screen.findByText('2 levels · 5 members');
    const levels = screen.getByRole('list', { name: 'Levels, top to leaf' });
    const items = within(levels).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('1Category2 members');
    expect(items[1]).toHaveTextContent('2ItemLeaf3 members');
    expect(screen.queryByText(/coming soon/i)).toBeNull();
  });

  it('adds a level at the leaf from the footer', async () => {
    const user = userEvent.setup();
    const add = vi.fn(() => json({ data: {}, modelVersion: 5 }, 201));
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'POST /api/admin/dimensions/1/levels': add },
    });
    const name = await screen.findByLabelText('New leaf level');
    expect(screen.getByRole('button', { name: 'Add level' })).toBeDisabled();
    await user.type(name, 'Variant');
    await user.click(screen.getByRole('button', { name: 'Add level' }));
    await waitFor(() => expect(add).toHaveBeenCalled());
    const [{ init }] = add.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ name: 'Variant' });
    await waitFor(() => expect(name).toHaveValue(''));
  });

  it('turns add off at the maximum number of levels, and says why', async () => {
    const levels = Array.from({ length: 10 }, (_, i) => ({ id: `l${i}`, name: `L${i}`, depth: i }));
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'GET /api/model': json({ ...MODEL, dimensions: [{ ...DIMENSION, levels }] }),
      },
    });
    expect(await screen.findByLabelText('New leaf level')).toBeDisabled();
    expect(screen.getByText('A dimension can have at most 10 levels.')).toBeInTheDocument();
  });

  it('renames a level inline: Enter saves and focus returns to its menu button', async () => {
    const user = userEvent.setup();
    const rename = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'PATCH /api/admin/dimensions/1/levels/12': rename },
    });
    await choose(user, 'Item', 'Rename');
    const input = await screen.findByLabelText('Name of level Item');
    await waitFor(() => expect(input).toHaveFocus());
    await user.clear(input);
    await user.type(input, 'SKU{Enter}');
    await waitFor(() => expect(rename).toHaveBeenCalled());
    const [{ init }] = rename.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ name: 'SKU' });
    await waitFor(() => expect(screen.queryByLabelText('Name of level Item')).toBeNull());
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Item' })).toHaveFocus(),
    );
  });

  it('cancels an inline rename with Esc, and keeps one row in edit mode at a time', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({ route: '/admin/dimensions/1', routes: READS });
    await choose(user, 'Category', 'Rename');
    await screen.findByLabelText('Name of level Category');
    await choose(user, 'Item', 'Rename');
    expect(await screen.findByLabelText('Name of level Item')).toBeInTheDocument();
    expect(screen.queryByLabelText('Name of level Category')).toBeNull();
    await user.click(screen.getByLabelText('Name of level Item'));
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('Name of level Item')).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Item' })).toHaveFocus(),
    );
    expect(calls.some((call) => call.key.startsWith('PATCH'))).toBe(false);
  });

  it('moves a level with Move up and Move down, sending the whole new order', async () => {
    const user = userEvent.setup();
    const reorder = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'POST /api/admin/dimensions/1/levels:reorder': reorder },
    });
    await screen.findByText('2 levels · 5 members');
    await user.click(screen.getByRole('button', { name: 'Actions for Category' }));
    expect(await screen.findByRole('menuitem', { name: 'Move up' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(screen.getByRole('menuitem', { name: 'Move down' }));
    await waitFor(() => expect(reorder).toHaveBeenCalled());
    const [{ init }] = reorder.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ levelIds: ['12', '11'] });
    expect(await screen.findByRole('status')).toHaveTextContent('Category moved to level 2 of 2');
  });

  it('moves a level by dragging it onto another', async () => {
    const reorder = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'POST /api/admin/dimensions/1/levels:reorder': reorder },
    });
    await screen.findByText('2 levels · 5 members');
    const [category, item] = within(
      screen.getByRole('list', { name: 'Levels, top to leaf' }),
    ).getAllByRole('listitem') as [HTMLElement, HTMLElement];
    expect(item).toHaveAttribute('draggable', 'true');
    const transfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(item, { dataTransfer: transfer });
    fireEvent.dragOver(category, { dataTransfer: transfer });
    fireEvent.drop(category, { dataTransfer: transfer });
    await waitFor(() => expect(reorder).toHaveBeenCalled());
    const [{ init }] = reorder.mock.calls[0] as unknown as [{ init: RequestInit }];
    expect(JSON.parse(String(init.body))).toEqual({ levelIds: ['12', '11'] });
  });

  it('ignores a drop on the row being dragged', async () => {
    const { calls } = renderApp({ route: '/admin/dimensions/1', routes: READS });
    await screen.findByText('2 levels · 5 members');
    const [category] = within(
      screen.getByRole('list', { name: 'Levels, top to leaf' }),
    ).getAllByRole('listitem') as [HTMLElement];
    const transfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(category, { dataTransfer: transfer });
    fireEvent.drop(category, { dataTransfer: transfer });
    expect(calls.some((call) => call.key.includes('reorder'))).toBe(false);
  });

  it('shows the server list of blocking data when a reorder is refused (D16)', async () => {
    const user = userEvent.setup();
    const blocked = json(
      {
        error: {
          code: 'model_constraint',
          message: 'Levels that hold members cannot change their depth',
          details: {
            blocking: [
              {
                kind: 'members',
                id: '11',
                code: 'Category',
                count: 2,
                description: 'level Category has 2 members',
              },
            ],
          },
        },
      },
      409,
    );
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'POST /api/admin/dimensions/1/levels:reorder': blocked },
    });
    await choose(user, 'Item', 'Move up');
    expect(await screen.findByText('This change is blocked by:')).toBeVisible();
    expect(screen.getByText(/level Category has 2 members/)).toBeVisible();
  });

  it('deletes a level after a confirmation with its member count', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(() => mutated());
    renderApp({
      route: '/admin/dimensions/1',
      routes: { ...READS, 'DELETE /api/admin/dimensions/1/levels/12': remove },
    });
    await screen.findByText('2 levels · 5 members');
    await choose(user, 'Item', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete level Item?' });
    expect(dialog).toHaveAccessibleDescription(
      '3 members at this level and their values will be deleted. This cannot be undone.',
    );
    expect(remove).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Delete level' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('shows the blocking data in the dialog when the server refuses (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1',
      routes: {
        ...READS,
        'DELETE /api/admin/dimensions/1/levels/12': BLOCKED(
          'The level still has members',
          'Item has 3 members',
        ),
      },
    });
    await choose(user, 'Item', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete level' }));
    expect(await within(dialog).findByText('The level still has members')).toBeInTheDocument();
    expect(within(dialog).getByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      'Item has 3 members',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete level' })).toBeDisabled();
  });
});

describe('member tree', () => {
  async function openTree() {
    const user = userEvent.setup();
    const view = renderApp({
      route: '/admin/dimensions/1?tab=members',
      routes: {
        ...READS,
        'PATCH /api/admin/dimensions/1/members/2': () => mutated(),
        'PATCH /api/admin/dimensions/1/members/4': () => mutated(),
        'POST /api/admin/dimensions/1/members': () => json({ data: {}, modelVersion: 5 }, 201),
        'DELETE /api/admin/dimensions/1/members/2?cascade=true': () => mutated(),
      },
    });
    const tree = await screen.findByRole('tree', { name: 'Product members' });
    return { user, tree, ...view };
  }

  const shown = (tree: HTMLElement) =>
    within(tree)
      .getAllByRole('treeitem')
      .map((item) => within(item).getByRole('button', { name: /^Select / }).textContent);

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

  it('shows each row with its code and level, and an empty attributes card until one is chosen', async () => {
    const { tree } = await openTree();
    const tools = within(tree).getAllByRole('treeitem')[0] as HTMLElement;
    expect(tools).toHaveTextContent('ToolsTOOLSCategory');
    expect(screen.getByText('Select a member')).toBeInTheDocument();
    expect(screen.getByText('5 members below All.', { exact: false })).toBeInTheDocument();
  });

  it('only renders the rows in the viewport for a large dimension', async () => {
    const count = 5000;
    const ids = ['1', ...Array.from({ length: count }, (_, i) => String(i + 2))];
    renderApp({
      route: '/admin/dimensions/1?tab=members',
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

  it('searches names and codes, opening the path to each match', async () => {
    const { user, tree } = await openTree();
    await user.type(screen.getByRole('searchbox', { name: 'Search members' }), 'ham');
    expect(shown(tree)).toEqual(['Tools', 'Hammer']);
    expect(screen.getByRole('button', { name: 'Expand all' })).toBeDisabled();
    await user.clear(screen.getByRole('searchbox', { name: 'Search members' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search members' }), 'BALL');
    expect(shown(screen.getByRole('tree'))).toEqual(['Toys', 'Ball']);
    await user.type(screen.getByRole('searchbox', { name: 'Search members' }), 'oon');
    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(screen.queryByRole('tree')).toBeNull();
  });

  it('renames a member inline from its menu', async () => {
    const { user, calls } = await openTree();
    await choose(user, 'Tools', 'Rename');
    const input = await screen.findByLabelText('New name for Tools');
    await waitFor(() => expect(input).toHaveFocus());
    await user.clear(input);
    await user.type(input, 'Hardware');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() =>
      expect(called(calls, 'PATCH /api/admin/dimensions/1/members/2')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/2')).toEqual({ name: 'Hardware' });
  });

  it('cancels an inline member rename with Esc', async () => {
    const { user, calls } = await openTree();
    await choose(user, 'Toys', 'Rename');
    await user.click(await screen.findByLabelText('New name for Toys'));
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('New name for Toys')).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Actions for Toys' })).toHaveFocus(),
    );
    expect(calls.some((call) => call.key.startsWith('PATCH'))).toBe(false);
  });

  it('adds a member under another one in a dialog, and opens the parent', async () => {
    const { user, calls, tree } = await openTree();
    await choose(user, 'Tools', 'Add Item');
    const dialog = await screen.findByRole('dialog', { name: 'New Item' });
    expect(dialog).toHaveTextContent('Under All › Tools.');
    await user.type(within(dialog).getByLabelText('Member code'), 'DRILL');
    await user.type(within(dialog).getByLabelText('Member name'), 'Drill');
    await user.click(within(dialog).getByRole('button', { name: 'Create member' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/dimensions/1/members')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/members')).toEqual({
      parentId: '2',
      code: 'DRILL',
      name: 'Drill',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(tree).getByText('Hammer')).toBeInTheDocument();
  });

  it('adds a top-level member from the card action, checking the fields first', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Add member' }));
    const dialog = await screen.findByRole('dialog', { name: 'New Category' });
    await user.click(within(dialog).getByRole('button', { name: 'Create member' }));
    expect(await within(dialog).findAllByText('Must not be empty.')).toHaveLength(2);
    await user.type(within(dialog).getByLabelText('Member code'), 'GAMES');
    await user.type(within(dialog).getByLabelText('Member name'), 'Games');
    await user.click(within(dialog).getByRole('button', { name: 'Create member' }));
    await waitFor(() => expect(called(calls, 'POST /api/admin/dimensions/1/members')).toBe(true));
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/members')).toMatchObject({ parentId: '1' });
  });

  it('does not offer to add a child below the leaf level', async () => {
    const { user } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    expect(await verbsOf(user, 'Hammer')).toEqual(['Rename', 'Move…', 'Delete']);
  });

  it('re-parents through the keyboard route, after a confirmation', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    await choose(user, 'Hammer', 'Move…');
    const chooser = await screen.findByRole('dialog', { name: 'Move Hammer' });
    await user.selectOptions(within(chooser).getByLabelText('New parent'), 'All › Toys');
    await user.click(within(chooser).getByRole('button', { name: 'Choose parent' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Move Hammer?' });
    expect(dialog).toHaveTextContent('Move All › Tools › Hammer under All › Toys');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Move member' }));
    await waitFor(() =>
      expect(called(calls, 'PATCH /api/admin/dimensions/1/members/4')).toBe(true),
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
    fireEvent.dragStart(hammer, { dataTransfer });
    fireEvent.dragOver(toys, { dataTransfer });
    fireEvent.drop(toys, { dataTransfer });
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('under All › Toys');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(calls.some((c) => c.key.startsWith('PATCH'))).toBe(false);
  });

  it('ignores a drop onto a parent at the wrong level', async () => {
    const { user } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    const hammer = screen.getByText('Hammer').closest('[role="treeitem"]') as HTMLElement;
    const saw = screen.getByText('Saw').closest('[role="treeitem"]') as HTMLElement;
    const dataTransfer = { setData: () => undefined, effectAllowed: '' };
    fireEvent.dragStart(hammer, { dataTransfer });
    fireEvent.drop(saw, { dataTransfer });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('deletes with cascade after confirmation', async () => {
    const { user, calls } = await openTree();
    await choose(user, 'Tools', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete member Tools?' });
    expect(dialog).toHaveTextContent('Tools has 2 descendants');
    await user.click(within(dialog).getByLabelText('Also delete its 2 descendants'));
    expect(dialog).toHaveTextContent('Tools, its 2 descendants and their values will be deleted.');
    await user.click(within(dialog).getByRole('button', { name: 'Delete member' }));
    await waitFor(() =>
      expect(called(calls, 'DELETE /api/admin/dimensions/1/members/2?cascade=true')).toBe(true),
    );
  });

  it('shows the server blocking list in the dialog when a member cannot be deleted', async () => {
    const user = userEvent.setup();
    renderApp({
      route: '/admin/dimensions/1?tab=members',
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
    await choose(user, 'Toys', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete member' }));
    expect(await within(dialog).findByRole('list', { name: 'Blocking data' })).toHaveTextContent(
      '12,400 values',
    );
    expect(within(dialog).getByRole('button', { name: 'Delete member' })).toBeDisabled();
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
      expect(called(calls, 'PATCH /api/admin/dimensions/1/members/4')).toBe(true),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/members/4')).toEqual({
      attributes: { colour: 'grey', weight: 2.5 },
    });
  });

  it('removes an attribute, and Cancel puts the saved ones back', async () => {
    const { user } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Expand Tools' }));
    await user.click(screen.getByRole('button', { name: 'Select Hammer' }));
    const grid = screen.getByRole('region', { name: 'Attributes of Hammer' });
    await user.click(within(grid).getByRole('button', { name: 'Remove colour' }));
    expect(within(grid).getByText('No attributes yet')).toBeInTheDocument();
    await user.click(within(grid).getByRole('button', { name: 'Cancel' }));
    expect(within(grid).getByLabelText('Value of colour')).toHaveValue('grey');
  });

  it('rejects an attribute without a name or with a bad number', async () => {
    const { user, calls } = await openTree();
    await user.click(screen.getByRole('button', { name: 'Select Toys' }));
    const grid = screen.getByRole('region', { name: 'Attributes of Toys' });
    expect(within(grid).getByText('No attributes yet')).toBeInTheDocument();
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

  it('says so when the dimension has no members yet', async () => {
    renderApp({
      route: '/admin/dimensions/1?tab=members',
      routes: {
        ...READS,
        'GET /api/dimensions/1/members': json({
          ...MEMBERS,
          members: {
            ids: ['1'],
            codes: ['ALL'],
            names: ['All'],
            parentIndex: [-1],
            levelIndex: [0],
            sortOrder: [0],
            isLeaf: [false],
          },
        }),
      },
    });
    expect(await screen.findByText('No members yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Add member' })).toHaveLength(2);
  });
});

describe('CSV import', () => {
  const PENDING = { id: 'abc', type: 'members', status: 'running', report: null };

  it('uploads the file, shows progress, then the validation report with row numbers', async () => {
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
    const file = new File(['dimension_code,code\n'], 'members.csv', { type: 'text/csv' });
    await user.upload(await screen.findByLabelText('Members CSV file'), file);
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByRole('progressbar', { name: 'Import progress' })).toBeInTheDocument();
    const issues = await screen.findByRole('table', { name: 'Import issues' }, { timeout: 5000 });
    expect(issues).toHaveTextContent('unknown parent X');
    expect(issues).toHaveTextContent('parent_code');
    expect(within(issues).getByRole('cell', { name: '7' })).toBeInTheDocument();
    expect(screen.getByText(/3 problems found; the first 1 are listed/)).toBeInTheDocument();
    expect(screen.getByText('Import failed validation')).toBeInTheDocument();
    expect(screen.getByLabelText('Import counts')).toHaveTextContent('Members read: 20');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(bodyOf(calls, 'POST /api/admin/imports')).toMatchObject({
      type: 'members',
      fileName: 'members.csv',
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
    expect(await screen.findByText('Import completed')).toBeInTheDocument();
    expect(screen.getByLabelText('Import counts')).toHaveTextContent('Members created: 5');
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
    await user.upload(
      await screen.findByLabelText('Members CSV file'),
      new File(['x'], 'm.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The file is too large');
  });

  it('offers a sample file built from the dimension', async () => {
    renderApp({ route: '/admin/dimensions/1?tab=import', routes: READS });
    const link = await screen.findByRole('link', { name: 'Download a sample file' });
    expect(link).toHaveAttribute('download', 'product_members_sample.csv');
    const csv = decodeURIComponent(
      (link.getAttribute('href') ?? '').replace('data:text/csv;charset=utf-8,', ''),
    );
    expect(csv.split('\n').slice(0, 3)).toEqual([
      'dimension_code,code,name,parent_code,depth,sort_order,attributes',
      'PRODUCT,EXAMPLE_1,Example Category,,0,1,',
      'PRODUCT,EXAMPLE_2,Example Item,EXAMPLE_1,1,1,"{""colour"":""grey""}"',
    ]);
  });
});
