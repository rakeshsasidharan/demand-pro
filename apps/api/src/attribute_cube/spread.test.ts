import { describe, expect, it } from 'vitest';
import { spreadAttributeEdit, type AttributeSpreadMeasure } from './spread';
import { cubeFixture, prng, randomPath, type CubeFixture } from './test_support';

const measure = (patch: Partial<AttributeSpreadMeasure> = {}): AttributeSpreadMeasure => ({
  id: 'units',
  aggregation: { default: 'sum' },
  editable: true,
  spreadFallback: 'equal',
  numberFormat: { decimals: 0 },
  ...patch,
});

/** A year period with 52 or more weeks, so edits span many leaf cells. */
function year(fixture: CubeFixture): string {
  return [...fixture.structure.periodWeeks.entries()].find(([, [lo, hi]]) => hi - lo >= 52)![0];
}

function snapshot(fixture: CubeFixture, id = 'units'): Float64Array {
  return Float64Array.from(fixture.cube.column(id));
}

describe('spreadAttributeEdit on grouped rows', () => {
  it('spreads an edit on one attribute value only to the main items that have it', () => {
    const fixture = cubeFixture({ products: 30, locations: 6, seed: 7, fill: 1 });
    const attribute = fixture.attributes[1]!;
    const path = [{ attributeId: attribute.attributeId, valueId: attribute.valueIds[0]! }];
    const scope = fixture.cube.resolveScope(path);
    const before = snapshot(fixture);
    const result = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path,
      periodId: year(fixture),
      target: 123_456,
    });
    expect(result).toMatchObject({
      ok: true,
      method: 'proportional',
      resultingValue: 123_456,
      roundingDelta: 0,
    });
    const inScope = new Set(scope.rows);
    const { weekCount } = fixture.structure;
    const after = fixture.cube.column('units');
    for (let row = 0; row < fixture.structure.rowCount; row += 1) {
      for (let week = 0; week < weekCount; week += 1) {
        if (!inScope.has(row)) {
          expect(after[row * weekCount + week]).toBe(before[row * weekCount + week]);
        }
      }
    }
    if (result.ok) {
      expect(result.edits.every((edit) => inScope.has(edit.row))).toBe(true);
      expect(
        result.edits.every(
          (edit) =>
            edit.previous ===
            (Number.isNaN(before[edit.row * weekCount + edit.week]!)
              ? null
              : before[edit.row * weekCount + edit.week]),
        ),
      ).toBe(true);
    }
  });

  it('makes the cell equal the target at every depth for sum measures (property)', () => {
    const fixture = cubeFixture({ products: 24, locations: 6, seed: 6, fill: 0.8 });
    const random = prng(31);
    const period = year(fixture);
    for (let run = 0; run < 60; run += 1) {
      const path = randomPath(fixture, random, 4);
      const target = Math.round(random() * 100_000);
      const result = spreadAttributeEdit(fixture.cube, {
        measure: measure(),
        path,
        periodId: period,
        target,
      });
      if (!result.ok) {
        expect(['no_basis']).toContain(result.code);
        continue;
      }
      expect(fixture.cube.cell('units', path, period)).toBe(target);
      // Totals above are consistent with the leaves (never stale).
      const total = fixture.cube.cell('units', [], period);
      let leaves = 0;
      const column = fixture.cube.column('units');
      for (const value of column) {
        leaves += Number.isNaN(value) ? 0 : value;
      }
      expect(total).toBe(leaves);
    }
  });

  it('leaves held leaves and closed weeks alone and spreads the rest around them', () => {
    const fixture = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 1 });
    const period = year(fixture);
    const [lo] = fixture.structure.periodWeeks.get(period)!;
    fixture.cube.applyHoldChanges([{ measureId: 'units', row: 3, week: lo + 5, held: true }]);
    const heldBefore = fixture.cube.baseValue('units', 3, lo + 5);
    const closedBefore = fixture.cube.baseValue('units', 3, lo + 1);
    const result = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path: [],
      periodId: period,
      target: 777_777,
      lockedWeekCount: lo + 3,
    });
    expect(result).toMatchObject({ ok: true, heldCount: 1, resultingValue: 777_777 });
    expect(fixture.cube.baseValue('units', 3, lo + 5)).toBe(heldBefore);
    expect(fixture.cube.baseValue('units', 3, lo + 1)).toBe(closedBefore);
    expect(fixture.cube.baseValue('units', 3, lo + 4)).not.toBeNull();
  });

  it('rejects when everything in the scope is locked, saying whether held or closed', () => {
    const fixture = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 1 });
    const period = year(fixture);
    const [lo, hi] = fixture.structure.periodWeeks.get(period)!;
    const closed = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path: [],
      periodId: period,
      target: 5,
      lockedWeekCount: hi,
    });
    expect(closed).toMatchObject({ ok: false, code: 'locked_in_scope' });
    const row = 0;
    const single = [...Array(hi - lo).keys()].map((at) => ({
      measureId: 'units',
      row,
      week: lo + at,
      held: true,
    }));
    fixture.cube.applyHoldChanges(single);
    const item = fixture.structure.mainItemIds[0]![fixture.structure.positions[0]!]!;
    const mainAttribute = fixture.attributes[0]!;
    const second = fixture.structure.mainItemIds[1]![fixture.structure.positions[1]!]!;
    const result = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path: [
        { attributeId: mainAttribute.attributeId, valueId: item },
        {
          attributeId: fixture.attributes.find((a) => a.dimensionId !== mainAttribute.dimensionId)!
            .attributeId,
          valueId: second,
        },
      ],
      periodId: period,
      target: 5,
    });
    expect(result).toMatchObject({ ok: false, code: 'held_in_scope' });
  });

  it('applies the equal fallback to an empty scope, or rejects when the measure says so', () => {
    const empty = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 0 });
    const period = year(empty);
    const ok = spreadAttributeEdit(empty.cube, {
      measure: measure(),
      path: [],
      periodId: period,
      target: 1040,
    });
    expect(ok).toMatchObject({ ok: true, method: 'equal', resultingValue: 1040 });
    const again = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 0 });
    expect(
      spreadAttributeEdit(again.cube, {
        measure: measure({ spreadFallback: 'reject' }),
        path: [],
        periodId: period,
        target: 5,
      }),
    ).toMatchObject({ ok: false, code: 'no_basis' });
  });

  it('checks eligibility, conflicts, validation and the size cap before it changes anything', () => {
    const fixture = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 1 });
    const period = year(fixture);
    const before = snapshot(fixture);
    const current = fixture.cube.cell('units', [], period);
    const checks = [
      spreadAttributeEdit(fixture.cube, {
        measure: measure({ editable: false }),
        path: [],
        periodId: period,
        target: 1,
      }),
      spreadAttributeEdit(fixture.cube, {
        measure: measure(),
        path: [],
        periodId: period,
        target: 1,
        expectedValue: (current ?? 0) + 1,
      }),
      spreadAttributeEdit(fixture.cube, {
        measure: measure({ validation: { max: 10 } }),
        path: [],
        periodId: period,
        target: 11,
      }),
      spreadAttributeEdit(fixture.cube, {
        measure: measure({ validation: { integer: true } }),
        path: [],
        periodId: period,
        target: 1.5,
      }),
      spreadAttributeEdit(
        fixture.cube,
        { measure: measure(), path: [], periodId: period, target: 1 },
        { maxLeafCells: 10 },
      ),
      spreadAttributeEdit(fixture.cube, {
        measure: measure(),
        path: [],
        periodId: period,
        target: null,
      }),
    ];
    expect(checks.map((check) => (check.ok ? 'ok' : check.code))).toEqual([
      'not_editable',
      'conflict',
      'validation',
      'validation',
      'scope_too_large',
      'validation',
    ]);
    expect(checks[1]).toMatchObject({ currentValue: current });
    expect(snapshot(fixture)).toEqual(before);
  });

  it('does not apply a dry run, and clears or sets a single cell', () => {
    const fixture = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 1 });
    const period = year(fixture);
    const before = snapshot(fixture);
    const dry = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path: [],
      periodId: period,
      target: 5000,
      dryRun: true,
    });
    expect(dry).toMatchObject({ ok: true, dryRun: true, edits: [] });
    expect(snapshot(fixture)).toEqual(before);
    // One main item in one week: a single leaf.
    const [lo] = fixture.structure.periodWeeks.get(period)!;
    const week = fixture.structure.weekIds[lo]!;
    const set = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path: [
        {
          attributeId: fixture.attributes[0]!.attributeId,
          valueId: fixture.structure.mainItemIds[0]![fixture.structure.positions[0]!]!,
        },
        {
          attributeId: fixture.attributes.find(
            (a) => a.dimensionId !== fixture.attributes[0]!.dimensionId,
          )!.attributeId,
          valueId: fixture.structure.mainItemIds[1]![fixture.structure.positions[1]!]!,
        },
      ],
      periodId: week,
      target: 42,
    });
    expect(set).toMatchObject({ ok: true, method: 'set', changedCells: 1 });
    expect(fixture.cube.baseValue('units', 0, lo)).toBe(42);
    const cleared = spreadAttributeEdit(fixture.cube, {
      measure: measure(),
      path: [
        {
          attributeId: fixture.attributes[0]!.attributeId,
          valueId: fixture.structure.mainItemIds[0]![fixture.structure.positions[0]!]!,
        },
        {
          attributeId: fixture.attributes.find(
            (a) => a.dimensionId !== fixture.attributes[0]!.dimensionId,
          )!.attributeId,
          valueId: fixture.structure.mainItemIds[1]![fixture.structure.positions[1]!]!,
        },
      ],
      periodId: week,
      target: null,
    });
    expect(cleared).toMatchObject({ ok: true, method: 'clear' });
    expect(fixture.cube.baseValue('units', 0, lo)).toBeNull();
  });

  it('rounds a weighted average to the measure precision without the largest-remainder step', () => {
    const fixture = cubeFixture({ products: 12, locations: 4, seed: 2, fill: 1 });
    const period = year(fixture);
    const result = spreadAttributeEdit(fixture.cube, {
      measure: measure({
        id: 'price',
        aggregation: { default: 'weightedAverage', weightMeasureId: 'units' },
        numberFormat: { decimals: 2 },
      }),
      path: [],
      periodId: period,
      target: 12.34,
    });
    expect(result).toMatchObject({ ok: true, method: 'proportional' });
    if (result.ok) {
      expect(Math.abs(result.roundingDelta)).toBeLessThan(0.01);
    }
  });
});
