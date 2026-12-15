import { describe, expect, it } from 'vitest';
import { MAX_HOLD_CELLS } from '../limits';
import { HoldRequestSchema, HoldResultSchema } from './holds';

const cell = { members: { d1: 'm1' }, measureId: 'x', periodId: 'p1' };
const request = { scenarioId: 's1', worksheetId: 'w1', cells: [cell], held: true };

function firstPath(input: unknown): string | undefined {
  const result = HoldRequestSchema.safeParse(input);
  return result.success ? undefined : result.error.issues[0]?.path.join('.');
}

describe('HoldRequestSchema', () => {
  it('accepts a hold and a release', () => {
    expect(HoldRequestSchema.safeParse(request).success).toBe(true);
    expect(HoldRequestSchema.safeParse({ ...request, held: false }).success).toBe(true);
  });

  it('needs at least one cell and at most the cap', () => {
    expect(firstPath({ ...request, cells: [] })).toBe('cells');
    const cells = Array.from({ length: MAX_HOLD_CELLS }, () => cell);
    expect(HoldRequestSchema.safeParse({ ...request, cells }).success).toBe(true);
    expect(firstPath({ ...request, cells: [...cells, cell] })).toBe('cells');
  });

  it('needs the held flag and rejects unknown fields', () => {
    expect(firstPath({ scenarioId: 's1', worksheetId: 'w1', cells: [cell] })).toBe('held');
    expect(firstPath({ ...request, extra: 1 })).toBe('');
    expect(firstPath({ ...request, cells: [{ ...cell, value: 1 }] })).toBe('cells.0');
    expect(firstPath({ ...request, cells: [{ ...cell, periodId: '' }] })).toBe('cells.0.periodId');
  });
});

describe('HoldResultSchema', () => {
  it('round-trips a result', () => {
    const result = {
      versions: { model: 1, scenario: 4 },
      results: [{ index: 0, leafCount: 12 }],
    };
    expect(HoldResultSchema.parse(JSON.parse(JSON.stringify(result)))).toEqual(result);
  });

  it('rejects a negative leaf count', () => {
    expect(
      HoldResultSchema.safeParse({
        versions: { model: 1, scenario: 4 },
        results: [{ index: 0, leafCount: -1 }],
      }).success,
    ).toBe(false);
  });
});
