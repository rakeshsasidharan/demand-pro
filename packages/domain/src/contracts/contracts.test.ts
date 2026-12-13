import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  CellEditRequestSchema,
  CellEditResultSchema,
  CellQueryResultSchema,
  CellQuerySchema,
  CompactIntersectionsSchema,
  CompactMembersSchema,
  EditRejectionReasonSchema,
  HealthResponseSchema,
  ErrorEnvelopeSchema,
  MAX_EDITS_PER_REQUEST,
  MAX_QUERY_MEASURES,
  MAX_QUERY_PERIODS,
  MAX_QUERY_ROWS,
  createErrorEnvelope,
  decodeIntersections,
  encodeIntersections,
  encodeMembers,
  formatIssuePath,
  validationErrorEnvelope,
} from '../index';

const query = {
  scenarioId: 's1',
  worksheetId: 'w1',
  rows: [{ members: { d1: 'm1' } }],
  slicers: {},
  measureIds: ['x'],
  periodIds: ['p1'],
};

const edit = {
  members: { d1: 'm1' },
  measureId: 'x',
  periodId: 'p1',
  value: 5,
  expectedValue: null,
};

const without = <T extends object>(value: T, key: keyof T): Partial<T> => {
  const copy = { ...value };
  delete copy[key];
  return copy;
};

const firstPath = (schema: z.ZodType, value: unknown) => {
  const result = schema.safeParse(value);
  return result.success ? undefined : result.error.issues[0]?.path.join('.');
};

describe('CellQuerySchema', () => {
  it('accepts a valid query and round-trips', () => {
    const parsed = CellQuerySchema.parse(query);
    expect(CellQuerySchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('accepts the maximum sizes and rejects one more', () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({ members: { d1: 'm1' } }));
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `id${i}`);
    expect(CellQuerySchema.safeParse({ ...query, rows: rows(MAX_QUERY_ROWS) }).success).toBe(true);
    expect(firstPath(CellQuerySchema, { ...query, rows: rows(MAX_QUERY_ROWS + 1) })).toBe('rows');
    expect(
      CellQuerySchema.safeParse({ ...query, measureIds: ids(MAX_QUERY_MEASURES) }).success,
    ).toBe(true);
    expect(firstPath(CellQuerySchema, { ...query, measureIds: ids(MAX_QUERY_MEASURES + 1) })).toBe(
      'measureIds',
    );
    expect(CellQuerySchema.safeParse({ ...query, periodIds: ids(MAX_QUERY_PERIODS) }).success).toBe(
      true,
    );
    expect(firstPath(CellQuerySchema, { ...query, periodIds: ids(MAX_QUERY_PERIODS + 1) })).toBe(
      'periodIds',
    );
  });

  it('reports the exact path of a bad nested member', () => {
    expect(firstPath(CellQuerySchema, { ...query, rows: [{ members: { d1: '' } }] })).toBe(
      'rows.0.members.d1',
    );
  });

  it('rejects missing fields and unknown keys', () => {
    expect(firstPath(CellQuerySchema, without(query, 'scenarioId'))).toBe('scenarioId');
    expect(CellQuerySchema.safeParse({ ...query, extra: 1 }).success).toBe(false);
  });
});

describe('CellQueryResultSchema flags', () => {
  const base = {
    versions: { model: 1, scenario: 1 },
    values: [[[1]]],
    meta: [[{ editable: true }]],
    lockedPeriods: [],
  };

  it('requires cellFlags and keeps them to the four bits', () => {
    expect(CellQueryResultSchema.safeParse(base).success).toBe(false);
    expect(CellQueryResultSchema.safeParse({ ...base, cellFlags: [[[15]]] }).success).toBe(true);
    expect(CellQueryResultSchema.safeParse({ ...base, cellFlags: [[[16]]] }).success).toBe(false);
    expect(CellQueryResultSchema.safeParse({ ...base, cellFlags: [[[-1]]] }).success).toBe(false);
  });
});

describe('CellEditSchema override fields', () => {
  it('accepts clear, a reason code and a note of up to 500 characters', () => {
    const request = {
      scenarioId: 's1',
      worksheetId: 'w1',
      edits: [{ ...edit, clear: true, reasonCode: 'PROMO', note: 'x'.repeat(500) }],
    };
    expect(CellEditRequestSchema.safeParse(request).success).toBe(true);
    expect(
      firstPath(CellEditRequestSchema, {
        ...request,
        edits: [{ ...edit, note: 'x'.repeat(501) }],
      }),
    ).toBe('edits.0.note');
    expect(
      firstPath(CellEditRequestSchema, { ...request, edits: [{ ...edit, reasonCode: '' }] }),
    ).toBe('edits.0.reasonCode');
  });

  it('knows the clear method and the reason and hold rejections', () => {
    expect(
      CellEditResultSchema.safeParse({
        versions: { model: 1, scenario: 2 },
        applied: [{ index: 0, method: 'clear', leafCount: 3, heldCount: 0, resultingValue: 4 }],
        rejected: [
          { index: 1, reason: 'reason_required', message: 'a reason is required' },
          { index: 2, reason: 'unknown_reason', message: 'unknown' },
          { index: 3, reason: 'held_in_scope', message: 'held' },
        ],
      }).success,
    ).toBe(true);
  });
});

describe('CellQueryResultSchema', () => {
  const result = {
    versions: { model: 3, scenario: 9 },
    values: [[[1, null, 2.5]]],
    meta: [[{ editable: false, reason: 'read_only_measure', nonDimensioned: ['d2'] }]],
    lockedPeriods: ['p0'],
    cellFlags: [[[0, 1, 3]]],
  };

  it('accepts a result including nulls and round-trips', () => {
    const parsed = CellQueryResultSchema.parse(result);
    expect(CellQueryResultSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('rejects unknown reasons, non-finite values and negative versions', () => {
    expect(
      firstPath(CellQueryResultSchema, {
        ...result,
        meta: [[{ editable: false, reason: 'because' }]],
      }),
    ).toBe('meta.0.0.reason');
    expect(firstPath(CellQueryResultSchema, { ...result, values: [[['x']]] })).toBe('values.0.0.0');
    expect(
      firstPath(CellQueryResultSchema, { ...result, versions: { model: -1, scenario: 0 } }),
    ).toBe('versions.model');
  });
});

describe('CellEditRequestSchema', () => {
  const request = { scenarioId: 's1', worksheetId: 'w1', edits: [edit] };

  it('accepts a valid request, with null values and dry run', () => {
    expect(CellEditRequestSchema.safeParse(request).success).toBe(true);
    expect(
      CellEditRequestSchema.safeParse({
        ...request,
        dryRun: true,
        edits: [{ ...edit, value: null, expectedValue: 3 }],
      }).success,
    ).toBe(true);
  });

  it('enforces the 5,000 edit cap and a minimum of one', () => {
    const edits = (n: number) => Array.from({ length: n }, () => edit);
    expect(
      CellEditRequestSchema.safeParse({ ...request, edits: edits(MAX_EDITS_PER_REQUEST) }).success,
    ).toBe(true);
    expect(
      firstPath(CellEditRequestSchema, { ...request, edits: edits(MAX_EDITS_PER_REQUEST + 1) }),
    ).toBe('edits');
    expect(firstPath(CellEditRequestSchema, { ...request, edits: [] })).toBe('edits');
  });

  it('rejects non-numeric, NaN and infinite values with the edit path', () => {
    expect(firstPath(CellEditRequestSchema, { ...request, edits: [{ ...edit, value: '5' }] })).toBe(
      'edits.0.value',
    );
    expect(
      firstPath(CellEditRequestSchema, { ...request, edits: [edit, { ...edit, value: Infinity }] }),
    ).toBe('edits.1.value');
    expect(
      firstPath(CellEditRequestSchema, { ...request, edits: [{ ...edit, expectedValue: NaN }] }),
    ).toBe('edits.0.expectedValue');
  });

  it('requires expectedValue and periodId', () => {
    const noExpected = without(edit, 'expectedValue');
    expect(firstPath(CellEditRequestSchema, { ...request, edits: [noExpected] })).toBe(
      'edits.0.expectedValue',
    );
    const noPeriod = without(edit, 'periodId');
    expect(firstPath(CellEditRequestSchema, { ...request, edits: [noPeriod] })).toBe(
      'edits.0.periodId',
    );
  });
});

describe('CellEditResultSchema', () => {
  const result = {
    versions: { model: 1, scenario: 2 },
    applied: [
      { index: 0, method: 'proportional', leafCount: 12, heldCount: 0, resultingValue: 100 },
    ],
    rejected: [{ index: 1, reason: 'conflict', currentValue: null, message: 'changed' }],
  };

  it('accepts and round-trips', () => {
    const parsed = CellEditResultSchema.parse(result);
    expect(CellEditResultSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('accepts every rejection reason from the spec and no others', () => {
    const reasons = [
      'not_editable',
      'not_spreadable',
      'validation',
      'conflict',
      'no_basis',
      'locked_in_scope',
      'held_in_scope',
      'mixed_sign',
      'scope_too_large',
      'reason_required',
      'unknown_reason',
    ];
    expect([...EditRejectionReasonSchema.options].sort()).toEqual([...reasons].sort());
    for (const reason of reasons) {
      expect(
        CellEditResultSchema.safeParse({
          ...result,
          rejected: [{ index: 0, reason, message: 'm' }],
        }).success,
      ).toBe(true);
    }
    expect(
      firstPath(CellEditResultSchema, {
        ...result,
        rejected: [{ index: 0, reason: 'nope', message: 'm' }],
      }),
    ).toBe('rejected.0.reason');
  });

  it('rejects unknown methods', () => {
    expect(
      firstPath(CellEditResultSchema, {
        ...result,
        applied: [{ index: 0, method: 'magic', leafCount: 1, heldCount: 0, resultingValue: 1 }],
      }),
    ).toBe('applied.0.method');
  });
});

describe('error envelope', () => {
  it('builds and validates envelopes with and without details', () => {
    const plain = createErrorEnvelope('not_found', 'Missing');
    expect(plain).toEqual({ error: { code: 'not_found', message: 'Missing' } });
    expect(ErrorEnvelopeSchema.parse(plain)).toEqual(plain);
    const detailed = createErrorEnvelope('model_constraint', 'Blocked', { blocking: ['x'] });
    expect(ErrorEnvelopeSchema.parse(detailed)).toEqual(detailed);
    expect(ErrorEnvelopeSchema.safeParse({ error: { message: 'x' } }).success).toBe(false);
  });

  it('formats paths with indices and keys', () => {
    expect(formatIssuePath(['edits', 3, 'periodId'])).toBe('edits[3].periodId');
    expect(formatIssuePath([])).toBe('');
    expect(formatIssuePath([0, 'a'])).toBe('[0].a');
  });

  it('turns a Zod failure into a path-specific validation envelope', () => {
    const parsed = CellEditRequestSchema.safeParse({
      scenarioId: 's',
      worksheetId: 'w',
      edits: [{ ...edit, periodId: '' }],
    });
    if (parsed.success) throw new Error('expected failure');
    const envelope = validationErrorEnvelope(parsed.error);
    expect(ErrorEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(envelope.error.code).toBe('validation_error');
    expect(envelope.error.message).toBe('Invalid request: edits[0].periodId: must not be empty');
    expect(envelope.error.details).toEqual([
      { path: 'edits[0].periodId', message: 'must not be empty' },
    ]);
  });

  it('handles root-level failures', () => {
    const parsed = CellEditRequestSchema.safeParse(null);
    if (parsed.success) throw new Error('expected failure');
    expect(validationErrorEnvelope(parsed.error).error.details).toEqual([
      expect.objectContaining({ path: '' }),
    ]);
  });
});

describe('compact members', () => {
  const members = [
    { id: '1', code: 'ALL', name: 'All', levelIndex: 0, sortOrder: 0, isLeaf: false },
    {
      id: '2',
      code: 'A',
      name: 'A',
      parentId: '1',
      levelIndex: 1,
      sortOrder: 1,
      isLeaf: true,
      attributes: { colour: 'red' },
    },
    { id: '3', code: 'B', name: 'B', parentId: '1', levelIndex: 1, sortOrder: 2, isLeaf: true },
  ];

  it('encodes columns with parent indices and null-filled attributes', () => {
    const compact = encodeMembers(members);
    expect(compact.parentIndex).toEqual([-1, 0, 0]);
    expect(compact.attributes).toEqual({ colour: [null, 'red', null] });
    expect(CompactMembersSchema.safeParse(compact).success).toBe(true);
  });

  it('round-trips parse → serialize → parse', () => {
    const compact = CompactMembersSchema.parse(encodeMembers(members));
    expect(CompactMembersSchema.parse(JSON.parse(JSON.stringify(compact)))).toEqual(compact);
  });

  it('omits attributes when no member has any', () => {
    expect(encodeMembers(members.slice(0, 1))).not.toHaveProperty('attributes');
  });

  it('throws when a parent is missing', () => {
    expect(() => encodeMembers([{ ...members[1]!, parentId: 'zzz' }])).toThrow(/not found/);
  });

  it('rejects columns of mismatched length and out-of-range parents', () => {
    const compact = encodeMembers(members);
    expect(firstPath(CompactMembersSchema, { ...compact, names: ['x'] })).toBe('names');
    expect(firstPath(CompactMembersSchema, { ...compact, attributes: { colour: ['a'] } })).toBe(
      'attributes.colour',
    );
    expect(firstPath(CompactMembersSchema, { ...compact, parentIndex: [-1, 0, 9] })).toBe(
      'parentIndex.2',
    );
  });
});

describe('compact intersections', () => {
  it('round-trips positions through base64 for every byte-length remainder', () => {
    for (const length of [0, 1, 2, 3, 4, 5, 6, 7]) {
      const positions = Int32Array.from({ length }, (_, i) => i * 70_000 - 5);
      const compact = encodeIntersections(positions, 1);
      expect(compact.count).toBe(length);
      expect(CompactIntersectionsSchema.safeParse(compact).success).toBe(true);
      const wire = CompactIntersectionsSchema.parse(JSON.parse(JSON.stringify(compact)));
      expect(Array.from(decodeIntersections(wire))).toEqual(Array.from(positions));
    }
  });

  it('honours stride and encodes little-endian', () => {
    const compact = encodeIntersections(Int32Array.from([1, 2, 3, 4]), 2);
    expect(compact).toEqual({ stride: 2, count: 2, data: 'AQAAAAIAAAADAAAABAAAAA==' });
  });

  it('round-trips a large payload', () => {
    const positions = Int32Array.from({ length: 50_000 }, (_, i) => (i * 2654435761) | 0);
    const compact = encodeIntersections(positions, 2);
    expect(Array.from(decodeIntersections(compact))).toEqual(Array.from(positions));
  });

  it('rejects bad strides, ragged input, bad base64 and wrong lengths', () => {
    expect(() => encodeIntersections(new Int32Array(3), 2)).toThrow(RangeError);
    expect(() => encodeIntersections(new Int32Array(2), 0)).toThrow(RangeError);
    expect(firstPath(CompactIntersectionsSchema, { stride: 1, count: 1, data: '!!!' })).toBe(
      'data',
    );
    expect(firstPath(CompactIntersectionsSchema, { stride: 2, count: 1, data: 'AQAAAA==' })).toBe(
      'data',
    );
    expect(firstPath(CompactIntersectionsSchema, { stride: 0, count: 0, data: '' })).toBe('stride');
    expect(() => decodeIntersections({ stride: 2, count: 1, data: 'AQAAAA==' })).toThrow();
  });
});

describe('HealthResponseSchema', () => {
  it('accepts a bare status and a status with the environment name', () => {
    expect(HealthResponseSchema.parse({ status: 'ok' })).toEqual({ status: 'ok' });
    expect(HealthResponseSchema.parse({ status: 'ok', environment: 'dev' })).toEqual({
      status: 'ok',
      environment: 'dev',
    });
  });

  it('rejects an empty environment, an unknown status and extra fields', () => {
    expect(HealthResponseSchema.safeParse({ status: 'ok', environment: '' }).success).toBe(false);
    expect(HealthResponseSchema.safeParse({ status: 'fine' }).success).toBe(false);
    expect(HealthResponseSchema.safeParse({ status: 'ok', extra: 1 }).success).toBe(false);
  });
});
