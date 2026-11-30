import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { TimeConfiguration } from '@demandpro/domain';
import { generateTimeMembers, validateTime } from './index';
import type { TimeIssueCode, TimeMember } from './types';

const base = generateTimeMembers({
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2025,
  horizonEndYear: 2026,
});

const clone = (): TimeMember[] => base.map((m) => ({ ...m }));

function mutate(id: string, change: Partial<TimeMember>): TimeMember[] {
  return clone().map((m) => (m.id === id ? { ...m, ...change } : m));
}

function codes(members: TimeMember[]): [TimeIssueCode, string][] {
  return validateTime(members).map((i) => [i.code, i.periodId]);
}

describe('validateTime', () => {
  it('accepts a generated calendar', () => {
    expect(validateTime(base)).toEqual([]);
    expect(validateTime([])).toEqual([]);
  });

  it('reports a duplicate id', () => {
    expect(codes([...clone(), { ...base[5]! }])).toContainEqual(['duplicate_id', base[5]!.id]);
  });

  it('reports invalid and inverted dates', () => {
    expect(codes(mutate('Y2025-W10', { startDate: '2025-02-30' }))).toContainEqual([
      'invalid_dates',
      'Y2025-W10',
    ]);
    expect(codes(mutate('Y2025-W10', { startDate: '2025-03-20' }))).toContainEqual([
      'invalid_dates',
      'Y2025-W10',
    ]);
  });

  it('reports a gap between sibling weeks', () => {
    const members = mutate('Y2025-W11', { startDate: '2025-03-11' });
    expect(codes(members)).toContainEqual(['sibling_gap', 'Y2025-W11']);
  });

  it('reports overlapping sibling weeks', () => {
    const members = mutate('Y2025-W11', { startDate: '2025-03-09' });
    expect(codes(members)).toContainEqual(['sibling_overlap', 'Y2025-W11']);
  });

  it('reports an orphan week with no parent and one with a missing parent', () => {
    const noParent = clone().map((m) => {
      if (m.id !== 'Y2025-W03') return m;
      const copy: Partial<TimeMember> = { ...m };
      delete copy.parentId;
      return copy as TimeMember;
    });
    expect(codes(noParent)).toContainEqual(['orphan', 'Y2025-W03']);
    expect(codes(mutate('Y2025-W03', { parentId: 'Y2025-M99' }))).toContainEqual([
      'orphan',
      'Y2025-W03',
    ]);
  });

  it('reports a child whose dates leave its parent', () => {
    // Week 5 reparented to the wrong month: the dates lie outside February.
    const members = mutate('Y2025-W05', { parentId: 'Y2025-M03' });
    expect(codes(members)).toContainEqual(['child_out_of_range', 'Y2025-W05']);
  });

  it('reports a parent whose children do not cover its dates', () => {
    const members = mutate('Y2025-M01', { endDate: '2025-02-09' });
    expect(codes(members)).toContainEqual(['parent_not_covered', 'Y2025-M01']);
  });

  it('reports a wrong parent level', () => {
    expect(codes(mutate('Y2025-W03', { parentId: 'Y2025-Q1' }))).toContainEqual([
      'wrong_parent_level',
      'Y2025-W03',
    ]);
  });

  it('reports a year with a parent', () => {
    expect(codes(mutate('Y2025', { parentId: 'Y2026' }))).toContainEqual([
      'year_has_parent',
      'Y2025',
    ]);
  });

  it('reports non-monotonic sort order', () => {
    expect(codes(mutate('Y2025-W05', { sortOrder: 1 }))).toContainEqual([
      'sort_order_not_monotonic',
      'Y2025-W05',
    ]);
    expect(codes(mutate('Y2025-Q2', { sortOrder: 20250 }))).toContainEqual([
      'sort_order_not_monotonic',
      'Y2025-Q2',
    ]);
  });

  it('reports a childless period and a wrong leaf flag', () => {
    const members = clone().filter((m) => m.parentId !== 'Y2025-M01');
    expect(codes(members)).toContainEqual(['childless_period', 'Y2025-M01']);
    expect(codes(mutate('Y2025-W01', { isLeaf: false }))).toContainEqual([
      'leaf_flag_mismatch',
      'Y2025-W01',
    ]);
  });

  it('gives each issue a message naming the period', () => {
    const [issue] = validateTime(mutate('Y2025-W11', { startDate: '2025-03-11' }));
    expect(issue?.message).toContain('Y2025-W11');
  });
});

describe('generated calendars always validate (property)', () => {
  const configs = fc.oneof(
    fc.record({
      type: fc.constant('gregorian_iso' as const),
      weekStartDay: fc.constantFrom(1 as const, 7 as const),
    }),
    fc.record({
      type: fc.constantFrom('fiscal_445' as const, 'fiscal_454' as const, 'fiscal_544' as const),
      weekStartDay: fc.constantFrom(1 as const, 7 as const),
      fiscalYearStart: fc.record({
        month: fc.integer({ min: 1, max: 12 }),
        weekday: fc.integer({ min: 1, max: 7 }),
      }),
    }),
  );

  it('passes the validator for any configuration and horizon', () => {
    fc.assert(
      fc.property(
        configs,
        fc.integer({ min: 1950, max: 2150 }),
        fc.integer({ min: 0, max: 6 }),
        (config, start, span) => {
          const full: TimeConfiguration = {
            ...config,
            horizonStartYear: start,
            horizonEndYear: start + span,
          };
          const members = generateTimeMembers(full);
          expect(validateTime(members)).toEqual([]);
          expect(members.filter((m) => m.level === 'year')).toHaveLength(span + 1);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('never changes existing ids or content when the horizon grows (property)', () => {
    fc.assert(
      fc.property(
        configs,
        fc.integer({ min: 1990, max: 2100 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 3 }),
        (config, start, span, before, after) => {
          const small = generateTimeMembers({
            ...config,
            horizonStartYear: start,
            horizonEndYear: start + span,
          });
          const large = generateTimeMembers({
            ...config,
            horizonStartYear: start - before,
            horizonEndYear: start + span + after,
          });
          const byId = new Map(large.map((m) => [m.id, JSON.stringify(m)]));
          for (const member of small) expect(byId.get(member.id)).toBe(JSON.stringify(member));
        },
      ),
      { numRuns: 100 },
    );
  });
});
