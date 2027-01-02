import type { HeaderBand, HeaderCell, TimeColumn } from '@demandpro/hierarchy';
import { describe, expect, it } from 'vitest';
import { attributeSetup } from '../attribute_test_support';
import {
  cellName,
  headerCellName,
  headerCellPath,
  groupRowName,
  visibleHeaderCells,
} from './grid_layout';

function cell(overrides: Partial<HeaderCell>): HeaderCell {
  return {
    key: 'g:x',
    kind: 'group',
    band: 0,
    colStart: 0,
    colSpan: 1,
    rowSpan: 1,
    periodId: 'x',
    label: 'X',
    partial: false,
    ...overrides,
  };
}

describe('visibleHeaderCells', () => {
  const band: HeaderBand = {
    band: 0,
    levelName: 'Year',
    cells: [
      cell({ key: 'a', colStart: 0, colSpan: 3 }),
      cell({ key: 'b', colStart: 3, colSpan: 2 }),
      cell({ key: 'c', colStart: 5, colSpan: 4 }),
    ],
  };

  it('keeps the cells that intersect the visible range, including wide ones that start before it', () => {
    expect(visibleHeaderCells(band, { first: 2, last: 3 }).map((c) => c.key)).toEqual(['a', 'b']);
    expect(visibleHeaderCells(band, { first: 6, last: 7 }).map((c) => c.key)).toEqual(['c']);
    expect(visibleHeaderCells(band, { first: 9, last: 12 })).toEqual([]);
  });
});

describe('headerCellPath', () => {
  it('uses the column path for a period cell and rebuilds the node of an expanded period', () => {
    const { controller } = attributeSetup();
    controller.expandAll();
    const model = controller.getViewModel();
    const quarter = model.bands
      .flatMap((band) => band.cells)
      .find((c) => c.kind === 'group' && c.periodId === 'q1');
    expect(quarter).toBeDefined();
    const path = headerCellPath(quarter as HeaderCell, model.columns);
    expect(path).toHaveLength(1);
    expect(path[0]).toMatchObject({ dimensionId: controller.timeAxisId, memberId: 'q1' });
    // The node must be the one the projection itself uses, or toggling would not find it.
    const week = model.columns.find((c) => c.periodId === 'w1') as TimeColumn;
    const ownCell = cell({
      kind: 'period',
      colStart: model.columns.indexOf(week),
      band: week.band,
    });
    expect(headerCellPath(ownCell, model.columns)).toBe(week.path);
    expect(path[0]?.depth).toBe(week.depth - 1);
  });

  it('rejects a cell outside the columns', () => {
    expect(() => headerCellPath(cell({ colStart: 4 }), [])).toThrow(RangeError);
  });
});

describe('accessible names', () => {
  it('names group rows, cells and headers as the tech spec says', () => {
    expect(groupRowName('Turin', { dimension: 'Server', attribute: 'Family' }, 'expanded')).toBe(
      'Turin, Server Family, expanded',
    );
    expect(
      groupRowName('T-1S-64C', { dimension: 'Server', attribute: 'Server Type' }, 'collapsed'),
    ).toBe('T-1S-64C, Server Server Type, collapsed');
    expect(groupRowName('EMEA', { dimension: 'Site', attribute: 'Region' }, undefined)).toBe(
      'EMEA, Site Region',
    );
    // The All row belongs to no attribute.
    expect(groupRowName('All', undefined, 'expanded')).toBe('All, expanded');
    expect(
      cellName({
        measure: 'Forecast',
        path: 'Turin, EMEA',
        period: 'Q2 2027',
        value: '1,250',
        editable: false,
      }),
    ).toBe('Forecast for Turin, EMEA, Q2 2027: 1,250, read-only');
    // The override, hold and lock words come between the value and the editability (UI spec §7).
    expect(
      cellName({
        measure: 'Consensus Forecast',
        path: 'Laptops, EMEA',
        period: 'Q2 2027',
        value: '1,250',
        editable: true,
        states: ['overridden', 'held'],
      }),
    ).toBe('Consensus Forecast for Laptops, EMEA, Q2 2027: 1,250, overridden, held, editable');
    expect(
      cellName({
        measure: 'Forecast',
        path: 'Turin',
        period: 'Q1',
        value: '5',
        editable: false,
        states: ['partly overridden', 'partly held', 'locked'],
      }),
    ).toBe('Forecast for Turin, Q1: 5, partly overridden, partly held, locked, read-only');
    expect(
      cellName({
        measure: 'Forecast',
        path: 'Laptops',
        period: 'Q2',
        value: undefined,
        editable: true,
      }),
    ).toBe('Forecast for Laptops, Q2: loading');
    expect(headerCellName(cell({ label: 'Q2' }), true)).toBe('Q2, expanded');
    expect(headerCellName(cell({ kind: 'period', label: 'Q3' }), true)).toBe('Q3, collapsed');
    expect(headerCellName(cell({ kind: 'period', label: 'W1' }), false)).toBe('W1');
  });
});
