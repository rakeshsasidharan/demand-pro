import { describe, expect, it } from 'vitest';
import {
  AttributeHistoryEntrySchema,
  AttributeHistoryQuerySchema,
  canonicalPath,
  HistoryShareSchema,
} from './attribute_history';
import { MAX_HISTORY_LIMIT } from './override_reasons';

describe('the attribute history contract (#231)', () => {
  it('reads the path as JSON, defaulting to the All row and the largest page', () => {
    const query = AttributeHistoryQuerySchema.parse({
      scenarioId: '1',
      measureId: '2',
      periodId: '3',
    });
    expect(query.path).toEqual([]);
    expect(query.limit).toBe(MAX_HISTORY_LIMIT);
    const withPath = AttributeHistoryQuerySchema.parse({
      scenarioId: '1',
      measureId: '2',
      periodId: '3',
      path: JSON.stringify([{ attributeId: 'a1', valueId: 'v1' }]),
      limit: '5',
      cursor: 'x',
    });
    expect(withPath.path).toEqual([{ attributeId: 'a1', valueId: 'v1' }]);
    expect(withPath.limit).toBe(5);
  });

  it('refuses a path that is not JSON steps, and limits past the maximum', () => {
    const base = { scenarioId: '1', measureId: '2', periodId: '3' };
    expect(AttributeHistoryQuerySchema.safeParse({ ...base, path: 'nope' }).success).toBe(false);
    expect(AttributeHistoryQuerySchema.safeParse({ ...base, path: '[{"a":1}]' }).success).toBe(
      false,
    );
    expect(
      AttributeHistoryQuerySchema.safeParse({ ...base, limit: String(MAX_HISTORY_LIMIT + 1) })
        .success,
    ).toBe(false);
  });

  it('takes a change for sum measures and a cell count otherwise', () => {
    expect(HistoryShareSchema.safeParse({ change: 40, changedCells: 4 }).success).toBe(true);
    expect(HistoryShareSchema.safeParse({ change: null, changedCells: 1 }).success).toBe(true);
    expect(HistoryShareSchema.safeParse({ changedCells: 4 }).success).toBe(true);
    expect(HistoryShareSchema.safeParse({ changedCells: 0 }).success).toBe(false);
  });

  it('describes an entry with its scope and share', () => {
    const entry = {
      at: '2026-12-30T10:00:00.000Z',
      user: 'ann@example.com',
      method: 'equal',
      oldAggregate: null,
      newAggregate: 100,
      leafCount: 10,
      reasonCode: null,
      reasonName: null,
      note: null,
      scope: {
        path: [{ attributeId: 'a1', valueId: 'v1', attributeName: 'Family', label: 'Turin' }],
        periodId: 'p1',
        periodName: 'W01',
      },
      sameCell: false,
      share: { change: 40, changedCells: 4 },
    };
    expect(AttributeHistoryEntrySchema.parse(entry)).toEqual(entry);
    expect(AttributeHistoryEntrySchema.safeParse({ ...entry, method: 'nope' }).success).toBe(false);
  });

  it('orders a path by attribute id, so the same steps in any order are one row', () => {
    const steps = [
      { attributeId: 'b', valueId: '2' },
      { attributeId: 'a', valueId: '1' },
    ];
    expect(canonicalPath(steps).map((step) => step.attributeId)).toEqual(['a', 'b']);
    expect(steps[0]?.attributeId).toBe('b');
  });
});
