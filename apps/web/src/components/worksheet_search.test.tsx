import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { CellCache } from '../worksheet/cell_cache';
import { WorksheetGridView } from '../worksheet/grid/worksheet_grid_view';
import { ATTRIBUTE_WORKSHEET, attributeSetup as setup } from '../worksheet/attribute_test_support';
import { TIME } from '../worksheet/test_support';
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

/** Rows Family › Vendor › Server Type › Region: every server at Americas, T-1S also at EMEA. */
function mount() {
  const world = setup();
  const cache = new CellCache({
    worksheetId: ATTRIBUTE_WORKSHEET.id,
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
        dimensionNames={{ server: 'Server', site: 'Site' }}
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
                dimensionIds: ['server', 'site'],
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
const groupRowKeys = (world: ReturnType<typeof setup>) =>
  world.controller.getViewModel().rows.flatMap((row) => (row.kind === 'group' ? [row.key] : []));

async function openWithShortcut(user: ReturnType<typeof userEvent.setup>) {
  await user.keyboard('{Control>}f{/Control}');
  return screen.findByPlaceholderText('Search row values by name or code');
}

describe('WorksheetSearch', () => {
  it('opens with Ctrl+F and counts every row where the value appears', async () => {
    const user = userEvent.setup();
    mount();
    const input = await openWithShortcut(user);
    expect(input).toHaveFocus();

    // Every server sells in the Americas, so the value shows under each of them.
    await user.type(input, 'americas');
    await waitFor(() => expect(status()).toHaveTextContent('3 matches'));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'AmericasTurin › Altos Computing › T-1S-64C',
      'AmericasTurin › Beta Systems › T-2S-96C',
      'AmericasGenoa › Altos Computing › G-1S-64C',
    ]);

    await user.clear(input);
    await user.type(input, 'no such value');
    await waitFor(() => expect(status()).toHaveTextContent('No matches'));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });

  it('opens from the toolbar button too', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(screen.getByRole('button', { name: /Search/ }));
    expect(await screen.findByPlaceholderText('Search row values by name or code')).toHaveFocus();
  });

  it('steps through matches in nested attributes with "n of N", revealing each one', async () => {
    const user = userEvent.setup();
    const world = mount();
    const input = await openWithShortcut(user);
    await user.type(input, 'americas');
    await waitFor(() => expect(status()).toHaveTextContent('3 matches'));
    // Collapsed by default: no Region row is visible under a server type.
    expect(groupRowKeys(world)).not.toContain(
      'family:turin/vendor:altos/server.main:t1/region:americas',
    );

    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(status()).toHaveTextContent('1 of 3');
    expect(groupRowKeys(world)).toContain(
      'family:turin/vendor:altos/server.main:t1/region:americas',
    );
    expect(world.interaction.getState().revealed).toMatchObject({
      rowKey: 'family:turin/vendor:altos/server.main:t1/region:americas',
      focus: false,
    });
    // The match is highlighted while the search stays open; the row does not take the keyboard.
    const grid = screen.getByRole('grid');
    await waitFor(() =>
      expect(within(grid).getByRole('rowheader', { current: true })).toHaveAccessibleName(
        /^Americas/,
      ),
    );
    expect(input).toBeInTheDocument();
    expect(document.activeElement).not.toHaveAttribute('data-row-key');
    // The list highlights the current match too.
    expect(screen.getByRole('option', { selected: true })).toHaveTextContent(
      'AmericasTurin › Altos Computing › T-1S-64C',
    );

    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(status()).toHaveTextContent('2 of 3');
    expect(groupRowKeys(world)).toContain(
      'family:turin/vendor:beta/server.main:t2/region:americas',
    );

    await user.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(status()).toHaveTextContent('1 of 3');
    // Previous from the first match wraps to the last.
    await user.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(status()).toHaveTextContent('3 of 3');
    expect(groupRowKeys(world)).toContain(
      'family:genoa/vendor:altos/server.main:g1/region:americas',
    );

    // F3 and Shift+F3 step from the input as well.
    await user.click(input);
    await user.keyboard('{F3}');
    expect(status()).toHaveTextContent('1 of 3');
    await user.keyboard('{Shift>}{F3}{/Shift}');
    expect(status()).toHaveTextContent('3 of 3');

    // Clearing the text removes the highlight; the revealed rows stay open.
    await user.clear(input);
    expect(world.interaction.getState().revealed).toBeUndefined();
    expect(groupRowKeys(world)).toContain(
      'family:genoa/vendor:altos/server.main:g1/region:americas',
    );
  });

  it('goes to a chosen match, closes, and focuses its row', async () => {
    const user = userEvent.setup();
    const world = mount();
    const input = await openWithShortcut(user);
    await user.type(input, 't-2s');
    await waitFor(() => expect(status()).toHaveTextContent('1 match'));
    await user.keyboard('{Enter}');

    await waitFor(() =>
      expect(screen.queryByPlaceholderText('Search row values by name or code')).toBeNull(),
    );
    const t2 = 'family:turin/vendor:beta/server.main:t2';
    expect(groupRowKeys(world)).toContain(t2);
    await waitFor(() => expect(document.activeElement).toHaveAttribute('data-row-key', t2));
    expect(document.activeElement).toHaveAttribute('aria-current', 'true');
  });

  it('focuses the current match when the search closes after stepping', async () => {
    const user = userEvent.setup();
    mount();
    const input = await openWithShortcut(user);
    await user.type(input, 'americas');
    await waitFor(() => expect(status()).toHaveTextContent('3 matches'));
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    await user.keyboard('{Escape}');

    await waitFor(() =>
      expect(document.activeElement).toHaveAttribute(
        'data-row-key',
        'family:turin/vendor:altos/server.main:t1/region:americas',
      ),
    );
  });

  it('finds only rows the filters keep', async () => {
    const user = userEvent.setup();
    const world = mount();
    world.controller.setFilterValues('family', ['genoa']);
    const input = await openWithShortcut(user);
    await user.type(input, 'americas');
    await waitFor(() => expect(status()).toHaveTextContent('1 match'));
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'AmericasGenoa › Altos Computing › G-1S-64C',
    ]);
  });
});
