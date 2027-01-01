import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ADMIN, json, PLANNER, renderApp } from '../test_utils';
import {
  ATTRIBUTE_MODEL,
  ATTRIBUTE_WORKSHEET,
  SERVER_ITEMS,
  SITE_ITEMS,
  TIME_MEMBERS,
} from './attribute_admin_test_support';

/** The value list page of one attribute (UI spec §10.10, #226). */

type Calls = Array<{ key: string; init: RequestInit }>;

const READS = {
  'GET /api/me': json(ADMIN),
  'GET /api/model': json(ATTRIBUTE_MODEL),
  'GET /api/worksheets': json([ATTRIBUTE_WORKSHEET]),
  'GET /api/dimensions/1/members': json(SERVER_ITEMS),
  'GET /api/dimensions/2/members': json(SITE_ITEMS),
  'GET /api/dimensions/9/members': json(TIME_MEMBERS),
};
const VENDOR = '/admin/dimensions/1/attributes/12';
const FAMILY = '/admin/dimensions/1/attributes/11';
const mutated = () => json({ data: { id: '130' }, modelVersion: 13 });
const bodyOf = (calls: Calls, key: string) =>
  JSON.parse(String(calls.find((call) => call.key === key)?.init.body));

const IN_USE = json(
  {
    error: {
      code: 'model_constraint',
      message: 'value ALTOS-COMPUTING of attribute VENDOR is used by 2 main items',
      details: {
        blocking: [
          {
            kind: 'attribute_value',
            id: '121',
            code: 'ALTOS-COMPUTING',
            count: 2,
            description: 'value ALTOS-COMPUTING of attribute VENDOR is used by 2 main items',
          },
          {
            kind: 'main_item',
            id: '101',
            code: 'TURIN-1S-64C',
            count: 1,
            description: 'main item TURIN-1S-64C (Turin 1S 64-core) uses it',
          },
          {
            kind: 'main_item',
            id: '102',
            code: 'GENOA-2S-96C',
            count: 1,
            description: 'main item GENOA-2S-96C (Genoa 2S 96-core) uses it',
          },
        ],
      },
    },
  },
  409,
);

async function rowOf(code: string): Promise<HTMLElement> {
  const table = await screen.findByRole('table', { name: 'Vendor values' });
  return within(table).getByText(code).closest('tr') as HTMLElement;
}

async function choose(user: ReturnType<typeof userEvent.setup>, code: string, verb: string) {
  await user.click(await screen.findByRole('button', { name: `Actions for ${code}` }));
  await user.click(await screen.findByRole('menuitem', { name: verb }));
}

describe('attribute value list page', () => {
  it('lists the codes, descriptions and how many main items use each value', async () => {
    renderApp({ route: VENDOR, routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Vendor values' })).toBeVisible();
    const altos = await rowOf('ALTOS-COMPUTING');
    expect(altos).toHaveTextContent('Altos Computing');
    expect(altos).toHaveTextContent('2');
    expect(await rowOf('BETA-SYSTEMS')).toHaveTextContent('0');
    // The blank value is listed, fixed and has no menu.
    const blank = await rowOf('-');
    expect(blank).toHaveTextContent('Blank');
    expect(within(blank).queryByRole('button', { name: /Actions for/ })).toBeNull();
    expect(screen.getByText(/3 values/)).toBeVisible();
  });

  it('offers Edit description and Delete for a value', async () => {
    const user = userEvent.setup();
    renderApp({ route: VENDOR, routes: READS });
    await user.click(await screen.findByRole('button', { name: 'Actions for BETA-SYSTEMS' }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Edit description', 'Delete']);
  });

  it('adds a value with a code and a description', async () => {
    const user = userEvent.setup();
    const create = vi.fn(() => json({ data: { id: '123' }, modelVersion: 13 }, 201));
    const { calls } = renderApp({
      route: VENDOR,
      routes: { ...READS, 'POST /api/admin/dimensions/1/attributes/12/values': create },
    });
    await user.click(await screen.findByRole('button', { name: 'Add value' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add Vendor value' });
    await user.type(within(dialog).getByLabelText('Code'), 'GAMMA');
    await user.type(within(dialog).getByLabelText('Description'), 'Gamma Works');
    await user.click(within(dialog).getByRole('button', { name: 'Add value' }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/attributes/12/values')).toEqual({
      code: 'GAMMA',
      description: 'Gamma Works',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('leaves the description out when it is empty, and asks for a code', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: VENDOR,
      routes: {
        ...READS,
        'POST /api/admin/dimensions/1/attributes/12/values': () =>
          json({ data: {}, modelVersion: 13 }, 201),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Add value' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Add value' }));
    expect(await within(dialog).findByText('Must not be empty.')).toBeVisible();
    expect(calls.some((call) => call.key.startsWith('POST'))).toBe(false);
    await user.type(within(dialog).getByLabelText('Code'), 'DELTA');
    await user.click(within(dialog).getByRole('button', { name: 'Add value' }));
    await waitFor(() =>
      expect(bodyOf(calls, 'POST /api/admin/dimensions/1/attributes/12/values')).toEqual({
        code: 'DELTA',
      }),
    );
  });

  it('shows the server refusal of a duplicate code in the dialog', async () => {
    const user = userEvent.setup();
    renderApp({
      route: VENDOR,
      routes: {
        ...READS,
        'POST /api/admin/dimensions/1/attributes/12/values': json(
          { error: { code: 'duplicate', message: 'value code "BETA-SYSTEMS" is already in use' } },
          409,
        ),
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Add value' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Code'), 'BETA-SYSTEMS');
    await user.click(within(dialog).getByRole('button', { name: 'Add value' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('already in use');
  });

  it('renames a description and never sends the code', async () => {
    const user = userEvent.setup();
    const { calls } = renderApp({
      route: VENDOR,
      routes: { ...READS, 'PATCH /api/admin/dimensions/1/attributes/12/values/122': mutated },
    });
    await choose(user, 'BETA-SYSTEMS', 'Edit description');
    const dialog = await screen.findByRole('dialog', { name: 'Edit BETA-SYSTEMS' });
    expect(within(dialog).queryByLabelText('Code')).toBeNull();
    const input = within(dialog).getByLabelText('Description');
    expect(input).toHaveValue('Beta Systems');
    await user.clear(input);
    await user.type(input, 'Beta Systems Ltd');
    await user.click(within(dialog).getByRole('button', { name: 'Save description' }));
    await waitFor(() =>
      expect(bodyOf(calls, 'PATCH /api/admin/dimensions/1/attributes/12/values/122')).toEqual({
        description: 'Beta Systems Ltd',
      }),
    );
  });

  it('deletes an unused value after a confirmation', async () => {
    const user = userEvent.setup();
    const remove = vi.fn(mutated);
    renderApp({
      route: VENDOR,
      routes: { ...READS, 'DELETE /api/admin/dimensions/1/attributes/12/values/122': remove },
    });
    await choose(user, 'BETA-SYSTEMS', 'Delete');
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete value BETA-SYSTEMS?' });
    await user.click(within(dialog).getByRole('button', { name: 'Delete value' }));
    await waitFor(() => expect(remove).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('refuses to delete a value in use and lists the main items that use it (D16)', async () => {
    const user = userEvent.setup();
    renderApp({
      route: VENDOR,
      routes: { ...READS, 'DELETE /api/admin/dimensions/1/attributes/12/values/121': IN_USE },
    });
    await choose(user, 'ALTOS-COMPUTING', 'Delete');
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('2 server types use it');
    await user.click(within(dialog).getByRole('button', { name: 'Delete value' }));
    const list = await within(dialog).findByRole('list', { name: 'Blocking data' });
    expect(list).toHaveTextContent('is used by 2 main items');
    expect(list).toHaveTextContent('TURIN-1S-64C');
    expect(list).toHaveTextContent('GENOA-2S-96C');
    expect(within(dialog).getByRole('button', { name: 'Delete value' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('exports the list as a file in the import format', async () => {
    renderApp({ route: VENDOR, routes: READS });
    const link = await screen.findByRole('link', { name: 'Export CSV' });
    expect(link).toHaveAttribute('download', 'server_vendor_values.csv');
    const href = link.getAttribute('href') ?? '';
    expect(decodeURIComponent(href.split(',').slice(1).join(','))).toBe(
      'code,description\nALTOS-COMPUTING,Altos Computing\nBETA-SYSTEMS,Beta Systems\n',
    );
  });

  it('imports a value file and shows what it did', async () => {
    const user = userEvent.setup();
    const imported = vi.fn(() =>
      json({
        data: {
          type: 'attribute_values',
          ok: true,
          issues: [],
          totalIssues: 0,
          truncated: false,
          stats: { valuesCreated: 1, valuesUpdated: 1, rows: 2 },
        },
        modelVersion: 13,
      }),
    );
    const { calls } = renderApp({
      route: VENDOR,
      routes: { ...READS, 'POST /api/admin/dimensions/1/attributes/12/values:import': imported },
    });
    const file = new File(['code,description\nGAMMA,Gamma\n'], 'vendors.csv', { type: 'text/csv' });
    await user.upload(await screen.findByLabelText('Vendor values CSV file'), file);
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByText('Import completed')).toBeVisible();
    expect(screen.getByLabelText('Import counts')).toHaveTextContent('Values created: 1');
    expect(bodyOf(calls, 'POST /api/admin/dimensions/1/attributes/12/values:import')).toEqual({
      csv: 'code,description\nGAMMA,Gamma\n',
      fileName: 'vendors.csv',
    });
  });

  it('lists the problems of a refused file by row', async () => {
    const user = userEvent.setup();
    renderApp({
      route: VENDOR,
      routes: {
        ...READS,
        'POST /api/admin/dimensions/1/attributes/12/values:import': json({
          data: {
            type: 'attribute_values',
            ok: false,
            issues: [{ file: 'v.csv', row: 3, column: 'code', reason: 'the code is empty' }],
            totalIssues: 1,
            truncated: false,
            stats: { valuesCreated: 0, valuesUpdated: 0, rows: 2 },
          },
          modelVersion: 12,
        }),
      },
    });
    await user.upload(
      await screen.findByLabelText('Vendor values CSV file'),
      new File(['code,description\n'], 'v.csv', { type: 'text/csv' }),
    );
    await user.click(screen.getByRole('button', { name: 'Upload and import' }));
    expect(await screen.findByText('Import failed validation')).toBeVisible();
    expect(screen.getByRole('table', { name: 'Import issues' })).toHaveTextContent(
      'the code is empty',
    );
  });

  it('links back to the dimension and shows the attribute in the breadcrumb', async () => {
    renderApp({ route: FAMILY, routes: READS });
    expect(await screen.findByRole('heading', { level: 1, name: 'Family values' })).toBeVisible();
    const nav = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect(await within(nav).findByRole('link', { name: 'Server' })).toHaveAttribute(
      'href',
      '/admin/dimensions/1',
    );
    expect(within(nav).getByText('Family values')).toBeVisible();
  });

  it('says so for an attribute or dimension that does not exist, and for time', async () => {
    const first = renderApp({ route: '/admin/dimensions/1/attributes/99', routes: READS });
    expect(await screen.findByText('Attribute not found')).toBeVisible();
    first.unmount();
    const second = renderApp({ route: '/admin/dimensions/42/attributes/12', routes: READS });
    expect(await screen.findByText('Dimension not found')).toBeVisible();
    second.unmount();
    renderApp({ route: '/admin/dimensions/9/attributes/12', routes: READS });
    expect(await screen.findByText('Dimension not found')).toBeVisible();
  });

  it('keeps planners out', async () => {
    renderApp({ route: VENDOR, routes: { ...READS, 'GET /api/me': json(PLANNER) } });
    expect(
      await screen.findByRole('heading', { name: 'Administrator access required' }),
    ).toBeVisible();
    expect(screen.queryByRole('table', { name: 'Vendor values' })).toBeNull();
  });
});
