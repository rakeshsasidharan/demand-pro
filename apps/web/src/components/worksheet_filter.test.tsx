import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { ATTRIBUTE_WORKSHEET, attributeSetup } from '../worksheet/attribute_test_support';
import type { FilterAttributeOption } from '../worksheet/attribute_worksheet_controller';
import { PICKER_LIMIT } from '../worksheet/picker_search';
import { WorksheetFilter } from './worksheet_filter';

const NAMES = { server: 'Server', site: 'Site' };

function mount(filters?: readonly FilterAttributeOption[]) {
  const world = attributeSetup();
  const user = userEvent.setup();
  render(
    <WorksheetFilter
      controller={world.controller}
      store={world.store}
      filters={filters ?? world.controller.filterAttributes()}
      dimensionNames={NAMES}
    />,
  );
  return { ...world, user };
}

async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: 'Filter' }));
  return screen.findByRole('dialog');
}

const groupLabels = (world: ReturnType<typeof attributeSetup>) =>
  world.controller
    .getViewModel()
    .rows.filter((row) => row.kind === 'group')
    .map((row) => row.label);

describe('WorksheetFilter', () => {
  it('has a tab per row dimension and a value picker per attribute and main item', async () => {
    const { user } = mount();
    const dialog = await open(user);
    expect(
      within(dialog)
        .getAllByRole('tab')
        .map((tab) => tab.textContent),
    ).toEqual(['Server', 'Site']);
    for (const name of ['Server Type', 'Family', 'Vendor']) {
      expect(within(dialog).getByRole('combobox', { name: `${name} filter` })).toHaveTextContent(
        'Any',
      );
    }
    await user.click(within(dialog).getByRole('tab', { name: 'Site' }));
    expect(within(dialog).getByRole('combobox', { name: 'Region filter' })).toBeInTheDocument();
    expect(within(dialog).getByRole('combobox', { name: 'Site filter' })).toBeInTheDocument();
  });

  it('chooses several values of an attribute, applying each choice at once', async () => {
    const world = mount();
    const { user } = world;
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('combobox', { name: 'Vendor filter' }));
    await user.click(await screen.findByRole('option', { name: /Beta Systems/ }));
    expect(world.store.getState().filter?.values?.get('vendor')).toEqual(new Set(['beta']));
    // Genoa has no Beta server, so only Turin is left.
    expect(groupLabels(world)).toEqual(['All', 'Turin']);
    expect(screen.getByRole('combobox', { name: 'Vendor filter' })).toHaveTextContent(
      'Beta Systems',
    );
    await user.click(screen.getByRole('option', { name: /Altos Computing/ }));
    expect(world.store.getState().filter?.values?.get('vendor')).toEqual(
      new Set(['beta', 'altos']),
    );
    expect(screen.getByRole('combobox', { name: 'Vendor filter' })).toHaveTextContent('2 chosen');
    expect(screen.getByRole('option', { name: /Altos Computing/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    // The trigger counts the attributes with a choice; it is hidden while its popover is open.
    expect(
      screen.getByRole('button', { name: /^Filter\s*1 active$/, hidden: true }),
    ).toBeInTheDocument();
    // A second click takes a value off again.
    await user.click(screen.getByRole('option', { name: /Altos Computing/ }));
    expect(world.store.getState().filter?.values?.get('vendor')).toEqual(new Set(['beta']));
  });

  it('filters by an attribute that is not on the rows', async () => {
    const rows = [
      { dimensionId: 'server', attributeId: 'family' },
      { dimensionId: 'site', attributeId: 'region' },
    ];
    const world = attributeSetup(undefined, { ...ATTRIBUTE_WORKSHEET, rows });
    const user = userEvent.setup();
    render(
      <WorksheetFilter
        controller={world.controller}
        store={world.store}
        filters={world.controller.filterAttributes()}
        dimensionNames={NAMES}
      />,
    );
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('combobox', { name: 'Server Type filter' }));
    await user.click(await screen.findByRole('option', { name: /G-1S-64C/ }));
    expect(groupLabels(world)).toEqual(['All', 'Genoa']);
  });

  it('searches the values by name or code', async () => {
    const { user } = mount();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole('combobox', { name: 'Server Type filter' }));
    await user.type(
      await screen.findByPlaceholderText('Search server type by name or code'),
      'g-1',
    );
    await waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        'G-1S-64CG1',
      ]),
    );
  });

  it('resets one attribute to Any, and Clear filters removes them all', async () => {
    const world = mount();
    const { user } = world;
    world.controller.setFilterValues('family', ['turin']);
    world.controller.setFilterValues('vendor', ['beta']);
    const dialog = await open(user);
    expect(within(dialog).getByRole('combobox', { name: 'Family filter' })).toHaveTextContent(
      'Turin',
    );
    await user.click(within(dialog).getByRole('combobox', { name: 'Family filter' }));
    await user.click(await screen.findByRole('button', { name: 'Any family' }));
    expect(world.store.getState().filter?.values?.has('family')).toBe(false);
    expect(world.store.getState().filter?.values?.get('vendor')).toEqual(new Set(['beta']));
    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('button', { name: 'Clear filters' }));
    expect(world.store.getState().filter).toBeUndefined();
    expect(within(dialog).getByRole('button', { name: 'Clear filters' })).toBeDisabled();
  });

  it('renders at most the picker limit of a long value list and says how many there are', async () => {
    const values = Array.from({ length: PICKER_LIMIT + 50 }, (_, at) => ({
      id: `v${at}`,
      code: `V${at}`,
      label: `Value ${at}`,
    }));
    const { user } = mount([
      { dimensionId: 'server', attributeId: 'family', name: 'Family', mainItem: false, values },
    ]);
    const dialog = await open(user);
    // A single dimension needs no tabs.
    expect(within(dialog).queryByRole('tab')).toBeNull();
    await user.click(within(dialog).getByRole('combobox', { name: 'Family filter' }));
    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(PICKER_LIMIT));
    expect(screen.getByText(/150/)).toBeInTheDocument();
  });

  it('shows nothing without row dimensions', () => {
    const world = attributeSetup();
    const { container } = render(
      <WorksheetFilter
        controller={world.controller}
        store={world.store}
        filters={[]}
        dimensionNames={NAMES}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
