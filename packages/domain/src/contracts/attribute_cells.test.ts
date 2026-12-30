import { describe, expect, it } from 'vitest';
import {
  AttributeCellEditRequestSchema,
  AttributeCellMetaSchema,
  AttributeCellQuerySchema,
  AttributeHoldRequestSchema,
  CellPathSchema,
  INVALID_PATH_CODE,
} from './attribute_cells';

const path = [
  { attributeId: '2', valueId: '5' },
  { attributeId: '3', valueId: '7' },
];

describe('the cell API on row paths', () => {
  it('queries rows by path, in any attribute order, and has no slicers', () => {
    const query = {
      scenarioId: '1',
      worksheetId: '1',
      rows: [{ path }, { path: [...path].reverse() }, { path: [] }],
      measureIds: ['1'],
      periodIds: ['1'],
    };
    expect(AttributeCellQuerySchema.safeParse(query).success).toBe(true);
    expect(AttributeCellQuerySchema.safeParse({ ...query, slicers: {} }).success).toBe(false);
    expect(
      AttributeCellQuerySchema.safeParse({ ...query, rows: [{ members: { '1': '2' } }] }).success,
    ).toBe(false);
  });

  it('limits a path to 10 steps and rejects steps without a value', () => {
    const step = (n: number) => ({ attributeId: String(n), valueId: '1' });
    expect(CellPathSchema.safeParse(Array.from({ length: 10 }, (_, n) => step(n))).success).toBe(
      true,
    );
    expect(CellPathSchema.safeParse(Array.from({ length: 11 }, (_, n) => step(n))).success).toBe(
      false,
    );
    expect(CellPathSchema.safeParse([{ attributeId: '1' }]).success).toBe(false);
  });

  it('edits and holds cells by path', () => {
    const edit = { path, measureId: '1', periodId: '1', value: 5, expectedValue: null };
    expect(
      AttributeCellEditRequestSchema.safeParse({ scenarioId: '1', worksheetId: '1', edits: [edit] })
        .success,
    ).toBe(true);
    expect(
      AttributeCellEditRequestSchema.safeParse({
        scenarioId: '1',
        worksheetId: '1',
        edits: [{ ...edit, path: undefined, members: {} }],
      }).success,
    ).toBe(false);
    expect(
      AttributeHoldRequestSchema.safeParse({
        scenarioId: '1',
        worksheetId: '1',
        cells: [{ path, measureId: '1', periodId: '1' }],
        held: true,
      }).success,
    ).toBe(true);
  });

  it('has no level_not_editable reason, and a code for a bad path', () => {
    expect(
      AttributeCellMetaSchema.safeParse({ editable: false, reason: 'level_not_editable' }).success,
    ).toBe(false);
    expect(
      AttributeCellMetaSchema.safeParse({ editable: false, reason: 'read_only_measure' }).success,
    ).toBe(true);
    expect(INVALID_PATH_CODE).toBe('invalid_path');
  });
});
