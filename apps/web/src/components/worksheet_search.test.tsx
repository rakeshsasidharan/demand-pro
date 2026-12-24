import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { CellCache } from '../worksheet/cell_cache';
import { WorksheetGridView } from '../worksheet/grid/worksheet_grid_view';
import { TIME, WORKSHEET, setup } from '../worksheet/test_support';
import { WorksheetSearch } from './worksheet_search';

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 280,
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  });
});

/** Product (Laptops: A, B; Desktops: C) × Location (East: X, Y; West: Z), all but B at Z. */
function mount() {
  const world = setup();
  const cache = new CellCache({
    worksheetId: WORKSHEET.id,
    fetcher: { cellsQuery: vi.fn(() => new Promise<never>(() => undefined)), versions: vi.fn() },
  });
  render(
    <TooltipProvider>
      <WorksheetSearch controller={world.controller} store={world.store} />
      <WorksheetGridView
        controller={world.controller}
        cache={cache}
        interaction={world.interaction}
        dimensions={world.dimensions}
        dimensionNames={{ product: 'Product', location: 'Location' }}
        rowDimensionIds={WORKSHEET.rowDimensionIds}
        timeIndex={TIME}
        measures={
          new Map([
            [
              'units',
              {
                name: 'Units',
                numberFormat: {
                  decimals: 0,
                  thousandsSeparator: true,
                  negativeStyle: 'minus',
                  nullDisplay: '—',
                },
              },
            ],
          ])
        }
      />
    </TooltipProvider>,
  );
  return world;
}

const status = () => screen.getByRole('status');
const memberRowKeys = (world: ReturnType<typeof setup>) =>
  world.controller.getViewModel().rows.flatMap((row) => (row.kind === 'member' ? [row.key] : []));

async function openWithShortcut(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('{Control>}f{/Control}');
  return screen.findByPlaceholderText('Search members by name or code');
}

describe('WorksheetSearch', () => {
  it('opens with Ctrl+F and counts every row where the member appears', async () => {
    const user = userEvent.setup();
    mount();
    const input = await openWithShortcut(user);
    expect(input).toHaveFocus();

    // Site X exists under every product leaf: A, B and C.
    await user.type(input, 'site x');
    await waitFor(() => expect(status()).toHaveTextContent('3 matches'));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Site XLaptop A › East',
      'Site XLaptop B › East',
      'Site XDesktop C › East',
    ]);

    await user.clear(input);
    await user.type(input, 'no such member');
    await waitFor(() => expect(status()).toHaveTextContent('No matches'));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('opens from the toolbar button too', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: /Search/ }));
    expect(await screen.findByPlaceholderText('Search members by name or code')).toHaveFocus();
  });

  it('steps through matches in nested dimensions with "n of N", revealing each one', async () => {
    const user = userEvent.setup();
    const world = mount();
    const input = await openWithShortcut(user);
    await user.type(input, 'site x');
    await waitFor(() => expect(status()).toHaveTextContent('3 matches'));
    // Collapsed by default: no Location row is visible under a product leaf.
    expect(memberRowKeys(world)).not.toContain('product:a/location:x');

    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(status()).toHaveTextContent('1 of 3');
    expect(memberRowKeys(world)).toContain('product:a/location:x');
    expect(world.interaction.getState().revealed).toMatchObject({
      rowKey: 'product:a/location:x',
      focus: false,
    });
    // The match is highlighted while the search stays open; the row does not take the keyboard.
    const grid = screen.getByRole('grid');
    await waitFor(() =>
      expect(within(grid).getByRole('rowheader', { current: true })).toHaveAccessibleName(
        /^Site X/,
      ),
    );
    expect(input).toBeInTheDocument();
    expect(document.activeElement).not.toHaveAttribute('data-row-key');
    // The list highlights the current match too.
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent(
      'Site XLaptop A › East',
    );

    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(status()).toHaveTextContent('2 of 3');
    expect(memberRowKeys(world)).toContain('product:b/location:x');

    await user.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(status()).toHaveTextContent('1 of 3');
    // Previous from the first match wraps to the last.
    await user.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(status()).toHaveTextContent('3 of 3');
    expect(memberRowKeys(world)).toContain('product:c/location:x');

    // F3 and Shift+F3 step from the input as well.
    await user.click(input);
    await user.keyboard('{F3}');
    expect(status()).toHaveTextContent('1 of 3');
    await user.keyboard('{Shift>}{F3}{/Shift}');
    expect(status()).toHaveTextContent('3 of 3');

    // Clearing the text removes the highlight; the revealed rows stay open.
    await user.clear(input);
    expect(world.interaction.getState().revealed).toBeUndefined();
    expect(memberRowKeys(world)).toContain('product:c/location:x');
  });

  it('goes to a chosen match, closes, and focuses its row', async () => {
    const user = userEvent.setup();
    const world = mount();
    const input = await openWithShortcut(user);
    await user.type(input, 'laptop b');
    await waitFor(() => expect(status()).toHaveTextContent('1 match'));
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(screen.queryByPlaceholderText('Search members by name or code')).toBeNull(),
    );
    expect(memberRowKeys(world)).toContain('product:b');
    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('data-row-key', 'product:b'),
    );
    expect(document.activeElement).toHaveAttribute('aria-current', 'true');
  });

  it('focuses the current match when the search closes after stepping', async () => {
    const user = userEvent.setup();
    mount();
    const input = await openWithShortcut(user);
    await user.type(input, 'site y');
    await waitFor(() => expect(status()).toHaveTextContent('3 matches'));
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    await user.keyboard('{Escape}');

    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute('data-row-key', 'product:a/location:y'),
    );
  });

  it('finds only rows the filters keep', async () => {
    const user = userEvent.setup();
    const world = mount();
    world.controller.setFilter('product', { memberIds: ['desktops'] });
    const input = await openWithShortcut(user);
    await user.type(input, 'site x');
    await waitFor(() => expect(status()).toHaveTextContent('1 match'));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Site XDesktop C › East',
    ]);
  });
});
