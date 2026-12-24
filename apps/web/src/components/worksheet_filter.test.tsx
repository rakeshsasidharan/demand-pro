import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { PICKER_LIMIT } from '../worksheet/picker_search';
import type { FilterControl, PickerMember } from '../worksheet/runtime';
import { setup } from '../worksheet/test_support';
import { WorksheetFilter } from './worksheet_filter';

const PRODUCT: FilterControl = {
  dimensionId: 'product',
  name: 'Product',
  levels: [
    { depth: 0, label: 'Category' },
    { depth: 1, label: 'Item' },
  ],
  members: [
    { id: 'laptops', name: 'Laptops', code: 'LAPTOPS', depth: 0, path: '' },
    { id: 'a', name: 'Laptop A', code: 'A', depth: 1, path: 'Laptops' },
    { id: 'b', name: 'Laptop B', code: 'B', depth: 1, path: 'Laptops' },
    { id: 'desktops', name: 'Desktops', code: 'DESKTOPS', depth: 0, path: '' },
    { id: 'c', name: 'Desktop C', code: 'C', depth: 1, path: 'Desktops' },
  ],
  attributes: [
    { name: 'colour', values: ['blue', 'red'] },
    { name: 'size', values: [1, 2] },
  ],
};

const LOCATION: FilterControl = {
  dimensionId: 'location',
  name: 'Location',
  levels: [
    { depth: 0, label: 'Region' },
    { depth: 1, label: 'Site' },
  ],
  members: [
    { id: 'east', name: 'East', code: 'EAST', depth: 0, path: '' },
    { id: 'x', name: 'Site X', code: 'X', depth: 1, path: 'East' },
    { id: 'y', name: 'Site Y', code: 'Y', depth: 1, path: 'East' },
    { id: 'west', name: 'West', code: 'WEST', depth: 0, path: '' },
    { id: 'z', name: 'Site Z', code: 'Z', depth: 1, path: 'West' },
  ],
  attributes: [],
};

function mount(filters: readonly FilterControl[] = [PRODUCT, LOCATION]) {
  const world = setup();
  render(<WorksheetFilter controller={world.controller} store={world.store} filters={filters} />);
  return world;
}

const optionNames = () =>
  screen.getAllByRole('option').map((option) => option.textContent?.trim() ?? '');
const productRows = (world: ReturnType<typeof setup>) =>
  world.controller
    .getViewModel()
    .rows.flatMap((row) =>
      row.kind === 'member' && row.dimensionId === 'product' ? [row.memberId] : [],
    );

async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /^Filter/ }));
  return screen.findByPlaceholderText(/^Search category/);
}

describe('WorksheetFilter', () => {
  it('filters by level membership, applying each choice at once', async () => {
    const user = userEvent.setup();
    const world = mount();
    await open(user);
    expect(optionNames()).toEqual(['LaptopsLAPTOPS', 'DesktopsDESKTOPS']);

    await user.click(screen.getByRole('option', { name: /^Laptops/ }));
    expect(world.store.getState().filters).toEqual({ product: { memberIds: ['laptops'] } });
    expect(world.controller.getViewModel().filtered).toBe(true);
    expect(productRows(world)).toEqual(['all', 'laptops']);
    expect(screen.getByText('1 chosen')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /^Laptops/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(screen.getByRole('button', { name: /^Filter/ })).toHaveTextContent('1');

    // Choosing it again removes the condition, and with it the filter.
    await user.click(screen.getByRole('option', { name: /^Laptops/ }));
    expect(world.store.getState().filters).toEqual({});
    expect(world.controller.getViewModel().filtered).toBe(false);
  });

  it('picks members from another level, searching by name or code', async () => {
    const user = userEvent.setup();
    const world = mount();
    await open(user);
    await user.click(screen.getByRole('combobox', { name: 'Level' }));
    await user.click(await screen.findByRole('option', { name: 'Item' }));
    const input = await screen.findByPlaceholderText(/^Search item/);
    expect(optionNames()).toEqual(['Laptop ALaptopsA', 'Laptop BLaptopsB', 'Desktop CDesktopsC']);

    await user.type(input, 'c');
    await waitFor(() => expect(optionNames()).toEqual(['Desktop CDesktopsC']));
    await user.click(screen.getByRole('option', { name: /^Desktop C/ }));
    expect(world.store.getState().filters).toEqual({ product: { memberIds: ['c'] } });
    expect(productRows(world)).toEqual(['all', 'desktops']);
  });

  it('filters by attribute values, and Any removes the condition', async () => {
    const user = userEvent.setup();
    const world = mount();
    await open(user);
    await user.click(screen.getByRole('combobox', { name: 'colour' }));
    await user.click(await screen.findByRole('option', { name: 'red' }));
    expect(world.store.getState().filters).toEqual({ product: { attributes: { colour: 'red' } } });

    await user.click(screen.getByRole('combobox', { name: 'size' }));
    await user.click(await screen.findByRole('option', { name: '2' }));
    expect(world.store.getState().filters).toEqual({
      product: { attributes: { colour: 'red', size: 2 } },
    });

    await user.click(screen.getByRole('combobox', { name: 'colour' }));
    await user.click(await screen.findByRole('option', { name: 'Any' }));
    expect(world.store.getState().filters).toEqual({ product: { attributes: { size: 2 } } });
  });

  it('keeps one filter per row dimension, each cleared on its own', async () => {
    const user = userEvent.setup();
    const world = mount();
    await open(user);
    await user.click(screen.getByRole('option', { name: /^Desktops/ }));

    await user.click(screen.getByRole('tab', { name: 'Location' }));
    await screen.findByPlaceholderText(/^Search region/);
    await user.click(screen.getByRole('option', { name: /^West/ }));
    expect(world.store.getState().filters).toEqual({
      product: { memberIds: ['desktops'] },
      location: { memberIds: ['west'] },
    });
    expect(screen.getByRole('button', { name: /^Filter/ })).toHaveTextContent('2');

    await user.click(screen.getByRole('button', { name: 'Clear location filter' }));
    expect(world.store.getState().filters).toEqual({ product: { memberIds: ['desktops'] } });
    expect(screen.getByRole('button', { name: 'Clear location filter' })).toBeDisabled();
  });

  it('renders only the first members of a large level', async () => {
    const user = userEvent.setup();
    const members: PickerMember[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `m${i}`,
      name: `Member ${i}`,
      code: `M${i}`,
      depth: 0,
      path: '',
    }));
    mount([{ ...PRODUCT, members, attributes: [] }]);
    const input = await open(user);
    expect(screen.getAllByRole('option')).toHaveLength(PICKER_LIMIT);
    expect(screen.getByText(/Showing 100 of 10,000 members/)).toBeInTheDocument();

    await user.type(input, 'member 9999');
    await waitFor(() => expect(optionNames()).toEqual(['Member 9999M9999']));
  });
});
