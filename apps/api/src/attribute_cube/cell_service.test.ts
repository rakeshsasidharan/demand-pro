import type { MeasureDefinition } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import {
  editAttributeCells,
  holdAttributeCells,
  queryAttributeCells,
  type AttributeCellContext,
} from './cell_service';
import { InvalidPathError } from './structure';
import { cubeFixture, type CubeFixture } from './test_support';

function context(fixture: CubeFixture, lockedWeekCount = 0): AttributeCellContext {
  const template = fixture.document.measures[0] as MeasureDefinition;
  const measures = new Map<string, MeasureDefinition>([
    [
      'units',
      {
        ...template,
        id: 'units',
        cubeId: fixture.cubeId,
        editable: true,
        aggregation: { default: 'sum' },
      },
    ],
    [
      'price',
      {
        ...template,
        id: 'price',
        cubeId: fixture.cubeId,
        editable: false,
        aggregation: { default: 'weightedAverage', weightMeasureId: 'units' },
      },
    ],
  ]);
  return {
    cubes: new Map([[fixture.cubeId, fixture.cube]]),
    measures,
    rowDimensionIds: [...fixture.structure.dimensionIds, 'elsewhere'],
    lockedWeekCount,
  };
}

const year = (fixture: CubeFixture): string =>
  [...fixture.structure.periodWeeks.entries()].find(([, [lo, hi]]) => hi - lo >= 52)![0];

describe('the cell service on row paths', () => {
  const fixture = cubeFixture({ products: 12, locations: 4, seed: 3, fill: 1 });
  const attribute = fixture.attributes[1]!;
  const path = [{ attributeId: attribute.attributeId, valueId: attribute.valueIds[0]! }];

  it('queries values, editability, locked periods and hold flags', () => {
    const [firstWeek] = fixture.structure.weekIds;
    const result = queryAttributeCells(context(fixture, 5), {
      rows: [{ path }, { path: [] }],
      measureIds: ['units', 'price'],
      periodIds: [year(fixture), firstWeek!],
    });
    expect(result.values).toHaveLength(2);
    expect(result.values[0]![0]).toHaveLength(2);
    expect(result.values[0]![0]![0]).toBe(fixture.cube.cell('units', path, year(fixture)));
    expect(result.meta[0]![0]).toMatchObject({ editable: true, nonDimensioned: ['elsewhere'] });
    expect(result.meta[0]![1]).toMatchObject({ editable: false, reason: 'read_only_measure' });
    expect(result.lockedPeriods).toEqual([firstWeek]);
    expect(result.cellFlags[0]![0]).toEqual([0, 0]);
  });

  it('answers the same cell for a path in either step order', () => {
    const two = [
      {
        attributeId: fixture.attributes[1]!.attributeId,
        valueId: fixture.attributes[1]!.valueIds[0]!,
      },
      {
        attributeId: fixture.attributes[0]!.attributeId,
        valueId: fixture.attributes[0]!.valueIds[0]!,
      },
    ];
    const result = queryAttributeCells(context(fixture), {
      rows: [{ path: two }, { path: [...two].reverse() }],
      measureIds: ['units'],
      periodIds: [year(fixture)],
    });
    expect(result.values[0]).toEqual(result.values[1]);
  });

  it('refuses a path the model does not have, before changing anything', () => {
    const before = Float64Array.from(fixture.cube.column('units'));
    expect(() =>
      queryAttributeCells(context(fixture), {
        rows: [{ path: [{ attributeId: 'x', valueId: 'y' }] }],
        measureIds: ['units'],
        periodIds: [year(fixture)],
      }),
    ).toThrow(InvalidPathError);
    expect(() =>
      editAttributeCells(context(fixture), {
        edits: [
          { path, measureId: 'units', periodId: year(fixture), value: 5, expectedValue: null },
          {
            path: [{ attributeId: 'x', valueId: 'y' }],
            measureId: 'units',
            periodId: year(fixture),
            value: 5,
            expectedValue: null,
          },
        ],
      }),
    ).toThrow(InvalidPathError);
    expect(fixture.cube.column('units')).toEqual(before);
  });

  it('applies a batch in order, reporting applied and rejected edits with the previous values', () => {
    const period = year(fixture);
    const current = fixture.cube.cell('units', path, period);
    const outcome = editAttributeCells(context(fixture), {
      edits: [
        { path, measureId: 'units', periodId: period, value: 9000, expectedValue: current },
        // The first edit moved the aggregate, so this expectation is stale (D1e).
        { path, measureId: 'units', periodId: period, value: 1, expectedValue: current },
        { path, measureId: 'price', periodId: period, value: 1, expectedValue: null },
      ],
    });
    expect(outcome.applied.map((a) => a.index)).toEqual([0]);
    expect(outcome.rejected.map((r) => [r.index, r.reason])).toEqual([
      [1, 'conflict'],
      [2, 'not_editable'],
    ]);
    expect(outcome.rejected[0]!.currentValue).toBe(9000);
    expect(outcome.changes.length).toBeGreaterThan(0);
    expect(outcome.changes.every((c) => c.previous !== c.value)).toBe(true);
    expect(fixture.cube.cell('units', path, period)).toBe(9000);
  });

  it('holds and releases the open leaves under a cell, and reports the flags', () => {
    const period = year(fixture);
    const first = holdAttributeCells(context(fixture, 2), {
      cells: [{ path, measureId: 'units', periodId: period }],
      held: true,
    });
    const scope = fixture.cube.resolveScope(path);
    const [lo, hi] = fixture.structure.periodWeeks.get(period)!;
    expect(first.results[0]!.leafCount).toBe(scope.rows.length * (hi - Math.max(lo, 2)));
    const flags = queryAttributeCells(context(fixture, 2), {
      rows: [{ path }],
      measureIds: ['units'],
      periodIds: [period],
    });
    // The two closed weeks are never held, so some leaves are held but not every one.
    expect(flags.cellFlags[0]![0]![0]).toBe(4);
    holdAttributeCells(context(fixture, 2), {
      cells: [{ path, measureId: 'units', periodId: period }],
      held: false,
    });
    expect(fixture.cube.heldLeafCount('units')).toBe(0);
  });
});
