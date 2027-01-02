import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ADMIN, PLANNER, errorResponse, json, renderApp } from '../test_utils';

const REASONS = [
  { id: '1', code: 'PROMO', name: 'Promotion', active: true, sortOrder: 1 },
  { id: '2', code: 'LATE', name: 'Late order', active: true, sortOrder: 2 },
  { id: '3', code: 'OLD', name: 'Retired reason', active: false, sortOrder: 3 },
];
const SHELL = { 'GET /api/worksheets': json([]) };
const LIST = 'GET /api/admin/override-reasons';

type Calls = Array<{ key: string; init: RequestInit }>;
const bodyOf = (calls: Calls, key: string, at = 0) =>
  JSON.parse(String(calls.filter((call) => call.key === key)[at]?.init.body));

async function choose(user: ReturnType<typeof userEvent.setup>, row: string, verb: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${row}` }));
  await user.click(await screen.findByRole('menuitem', { name: verb }));
}

function mountAdmin(routes: Parameters<typeof renderApp>[0]['routes'] = {}) {
  return renderApp({
    route: '/admin/reason-codes',
    routes: { 'GET /api/me': json(ADMIN), ...SHELL, [LIST]: json({ reasons: REASONS }), ...routes },
  });
}

describe('reason codes page', () => {
  it('lists every code in order with its status, and shows it in the sidebar', async () => {
    mountAdmin();
    expect(await screen.findByRole('heading', { level: 1, name: 'Reason codes' })).toBeVisible();
    const table = await screen.findByRole('table', { name: 'Reason codes' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent)).toEqual([
      'Promotion',
      'Late order',
      'Retired reason',
    ]);
    expect(within(rows[0] as HTMLElement).getByText('Active')).toBeInTheDocument();
    expect(within(rows[2] as HTMLElement).getByText('Inactive')).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Admin' })).getByRole('link', {
        name: 'Reason codes',
      }),
    ).toHaveAttribute('href', '/admin/reason-codes');
  });

  it('adds a reason code at the end of the list', async () => {
    const user = userEvent.setup();
    const { calls } = mountAdmin({
      'POST /api/admin/override-reasons': json(
        { data: { id: '4', code: 'SUPPLY', name: 'Supply issue', active: true, sortOrder: 4 } },
        201,
      ),
    });
    await user.click(await screen.findByRole('button', { name: 'New reason code' }));
    const dialog = await screen.findByRole('dialog', { name: 'New reason code' });
    await user.click(within(dialog).getByRole('button', { name: 'Add reason code' }));
    expect(
      await within(dialog).findAllByText(/must not be empty|required|Too small/i),
    ).not.toHaveLength(0);
    await user.type(within(dialog).getByLabelText('Reason code'), 'SUPPLY');
    await user.type(within(dialog).getByLabelText('Reason name'), 'Supply issue');
    await user.click(within(dialog).getByRole('button', { name: 'Add reason code' }));
    await waitFor(() =>
      expect(bodyOf(calls, 'POST /api/admin/override-reasons')).toEqual({
        code: 'SUPPLY',
        name: 'Supply issue',
        sortOrder: 4,
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // The list is read again.
    expect(calls.filter((call) => call.key === LIST).length).toBeGreaterThan(1);
  });

  it('shows the server message when a code already exists', async () => {
    const user = userEvent.setup();
    mountAdmin({
      'POST /api/admin/override-reasons': errorResponse(
        409,
        'conflict',
        'code PROMO already exists',
      ),
    });
    await user.click(await screen.findByRole('button', { name: 'New reason code' }));
    const dialog = await screen.findByRole('dialog', { name: 'New reason code' });
    await user.type(within(dialog).getByLabelText('Reason code'), 'PROMO');
    await user.type(within(dialog).getByLabelText('Reason name'), 'Again');
    await user.click(within(dialog).getByRole('button', { name: 'Add reason code' }));
    expect(await within(dialog).findByText('code PROMO already exists')).toBeInTheDocument();
  });

  it('renames a code and keeps its code', async () => {
    const user = userEvent.setup();
    const { calls } = mountAdmin({
      'PATCH /api/admin/override-reasons/1': json({ data: { ...REASONS[0], name: 'Promo event' } }),
    });
    await choose(user, 'Promotion', 'Rename');
    const dialog = await screen.findByRole('dialog', { name: 'Rename reason code PROMO' });
    const name = within(dialog).getByLabelText('Reason name');
    expect(name).toHaveValue('Promotion');
    await user.clear(name);
    await user.type(name, 'Promo event');
    await user.click(within(dialog).getByRole('button', { name: 'Save name' }));
    await waitFor(() =>
      expect(bodyOf(calls, 'PATCH /api/admin/override-reasons/1')).toEqual({ name: 'Promo event' }),
    );
  });

  it('moves a code up and down by swapping the orders of neighbours', async () => {
    const user = userEvent.setup();
    const { calls } = mountAdmin({
      'PATCH /api/admin/override-reasons/1': json({ data: REASONS[0] }),
      'PATCH /api/admin/override-reasons/2': json({ data: REASONS[1] }),
    });
    await choose(user, 'Late order', 'Move up');
    await waitFor(() =>
      expect(calls.filter((call) => call.key.startsWith('PATCH'))).toHaveLength(2),
    );
    expect(bodyOf(calls, 'PATCH /api/admin/override-reasons/2')).toEqual({ sortOrder: 1 });
    expect(bodyOf(calls, 'PATCH /api/admin/override-reasons/1')).toEqual({ sortOrder: 2 });
  });

  it('cannot move the first code up or the last one down', async () => {
    const user = userEvent.setup();
    mountAdmin();
    await user.click(await screen.findByRole('button', { name: 'Actions for Promotion' }));
    expect(await screen.findByRole('menuitem', { name: 'Move up' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Actions for Retired reason' }));
    expect(await screen.findByRole('menuitem', { name: 'Move down' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('deactivates a code after a confirmation, and activates an inactive one at once', async () => {
    const user = userEvent.setup();
    const { calls } = mountAdmin({
      'PATCH /api/admin/override-reasons/1': json({ data: { ...REASONS[0], active: false } }),
      'PATCH /api/admin/override-reasons/3': json({ data: { ...REASONS[2], active: true } }),
    });
    await choose(user, 'Promotion', 'Deactivate');
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Deactivate reason code Promotion?',
    });
    expect(within(dialog).getByText(/keep it in their history/)).toBeInTheDocument();
    expect(calls.some((call) => call.key.startsWith('PATCH'))).toBe(false);
    await user.click(within(dialog).getByRole('button', { name: 'Deactivate reason code' }));
    await waitFor(() =>
      expect(bodyOf(calls, 'PATCH /api/admin/override-reasons/1')).toEqual({ active: false }),
    );

    await choose(user, 'Retired reason', 'Activate');
    await waitFor(() =>
      expect(bodyOf(calls, 'PATCH /api/admin/override-reasons/3')).toEqual({ active: true }),
    );
  });

  it('never offers to delete a code', async () => {
    const user = userEvent.setup();
    mountAdmin();
    await user.click(await screen.findByRole('button', { name: 'Actions for Promotion' }));
    const verbs = (await screen.findAllByRole('menuitem')).map((item) => item.textContent);
    expect(verbs).toEqual(['Rename', 'Move up', 'Move down', 'Deactivate']);
  });

  it('shows an empty state with the action when there are no codes', async () => {
    mountAdmin({ [LIST]: json({ reasons: [] }) });
    expect(await screen.findByText('No reason codes yet')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New reason code' }).length).toBeGreaterThan(0);
  });

  it('shows an error with Retry when the list cannot be loaded', async () => {
    const user = userEvent.setup();
    let fail = true;
    mountAdmin({
      [LIST]: () =>
        fail ? errorResponse(500, 'internal_error', 'Database down') : json({ reasons: REASONS }),
    });
    expect(await screen.findByText('Reason codes could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Database down')).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('table', { name: 'Reason codes' })).toBeInTheDocument();
  });
});

describe('reason codes page for planners', () => {
  it('shows a planner the forbidden state and asks for no reason codes', async () => {
    const { calls } = renderApp({
      route: '/admin/reason-codes',
      routes: { 'GET /api/me': json(PLANNER), ...SHELL },
    });
    expect(await screen.findByText('Administrator access required')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toHaveAttribute('href', '/');
    expect(screen.queryByRole('heading', { level: 1, name: 'Reason codes' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Admin' })).toBeNull();
    expect(calls.some((call) => call.key === LIST)).toBe(false);
  });

  it('shows the forbidden state when the server answers 403', async () => {
    mountAdmin({ [LIST]: errorResponse(403, 'forbidden', 'Administrators only') });
    expect(await screen.findByText('Administrator access required')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to worksheets' })).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Reason codes' })).toBeNull();
  });
});
