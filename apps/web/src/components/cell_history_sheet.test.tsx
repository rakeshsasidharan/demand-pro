import type {
  AttributeHistoryEntry,
  AttributeHistoryResult,
  NumberFormat,
} from '@demandpro/domain';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CellHistorySheet, shareText } from './cell_history_sheet';

const FORMAT: NumberFormat = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
};

function entry(overrides: Partial<AttributeHistoryEntry> = {}): AttributeHistoryEntry {
  return {
    at: '2026-12-30T10:00:00.000Z',
    user: 'ann@example.com',
    method: 'equal',
    oldAggregate: 60,
    newAggregate: 100,
    leafCount: 10,
    reasonCode: null,
    reasonName: null,
    note: null,
    scope: {
      path: [{ attributeId: 'a1', valueId: 'v1', attributeName: 'Family', label: 'Turin' }],
      periodId: 'q1',
      periodName: 'Q1',
    },
    sameCell: false,
    share: { change: 40, changedCells: 4 },
    ...overrides,
  };
}

function renderSheet(loadPage: (cursor: string | undefined) => Promise<AttributeHistoryResult>) {
  const onOpenChange = vi.fn();
  const view = render(
    <CellHistorySheet
      open
      onOpenChange={onOpenChange}
      cellLabel="Vendor = Altos, Q1 · Units"
      numberFormat={FORMAT}
      loadPage={loadPage}
    />,
  );
  return { ...view, onOpenChange };
}

describe('CellHistorySheet (#231)', () => {
  it('shows the whole edit and this row’s share', async () => {
    renderSheet(() =>
      Promise.resolve({
        entries: [entry({ reasonCode: 'PROMO', reasonName: 'Promotion', note: 'Launch week' })],
      }),
    );
    const list = await screen.findByRole('list', { name: 'Edits' });
    const item = within(list).getByRole('listitem');
    expect(item).toHaveTextContent('Spread evenly');
    expect(item).toHaveTextContent('Turin, Q1: 60 → 100');
    expect(item).toHaveTextContent('+40 to this row');
    expect(item).toHaveTextContent('ann@example.com');
    expect(item).toHaveTextContent('Reason: Promotion');
    expect(item).toHaveTextContent('Launch week');
    expect(screen.getByText('Vendor = Altos, Q1 · Units')).toBeInTheDocument();
  });

  it('leaves the share out for an edit made on this very cell', async () => {
    renderSheet(() =>
      Promise.resolve({
        entries: [entry({ sameCell: true, share: { change: 100, changedCells: 10 } })],
      }),
    );
    const item = await screen.findByRole('listitem');
    expect(item).not.toHaveTextContent('to this row');
  });

  it('counts the changed cells of a measure that does not add up', async () => {
    renderSheet(() => Promise.resolve({ entries: [entry({ share: { changedCells: 12 } })] }));
    expect(await screen.findByText("12 of this row's cells changed")).toBeInTheDocument();
  });

  it('marks rows from before the conversion and shows holds without values', async () => {
    renderSheet(() =>
      Promise.resolve({
        entries: [
          entry({
            method: 'hold',
            scope: { path: [], periodId: null, periodName: null, legacy: true },
            share: undefined,
          }),
        ],
      }),
    );
    const item = await screen.findByRole('listitem');
    expect(item).toHaveTextContent('Hold');
    expect(item).toHaveTextContent('All');
    expect(item).not.toHaveTextContent('→');
    expect(item).toHaveTextContent('Recorded before attribute dimensions');
  });

  it('loads the next page with the cursor', async () => {
    const loadPage = vi.fn((cursor: string | undefined) =>
      Promise.resolve(
        cursor === undefined
          ? { entries: [entry({ user: 'first@example.com' })], next: 'c1' }
          : { entries: [entry({ user: 'second@example.com' })] },
      ),
    );
    renderSheet(loadPage);
    await screen.findByText('first@example.com');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('second@example.com')).toBeInTheDocument();
    expect(loadPage).toHaveBeenLastCalledWith('c1');
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('says when no edit changed the cell, and retries after a failure', async () => {
    const loadPage = vi
      .fn<(cursor: string | undefined) => Promise<AttributeHistoryResult>>()
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ entries: [] });
    renderSheet(loadPage);
    expect(await screen.findByText('Network down')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No edits changed this cell yet/)).toBeInTheDocument();
  });

  it('reloads each time it opens', async () => {
    const loadPage = vi.fn(() => Promise.resolve({ entries: [entry()] }));
    const { rerender } = renderSheet(loadPage);
    await screen.findByRole('listitem');
    const props = {
      onOpenChange: vi.fn(),
      cellLabel: 'x',
      numberFormat: FORMAT,
      loadPage,
    };
    rerender(<CellHistorySheet open={false} {...props} />);
    rerender(<CellHistorySheet open {...props} />);
    await screen.findByRole('listitem');
    expect(loadPage).toHaveBeenCalledTimes(2);
  });
});

describe('shareText', () => {
  it('writes the change with its sign and the measure’s format', () => {
    expect(shareText({ change: 1500, changedCells: 3 }, FORMAT, 'en-US')).toBe(
      '+1,500 to this row',
    );
    expect(shareText({ change: -40, changedCells: 3 }, FORMAT, 'en-US')).toBe('-40 to this row');
    expect(shareText({ change: 0, changedCells: 3 }, FORMAT, 'en-US')).toBe(
      'No net change to this row',
    );
    expect(shareText({ change: null, changedCells: 1 }, FORMAT, 'en-US')).toBe(
      '1 cell of this row changed',
    );
  });
});
