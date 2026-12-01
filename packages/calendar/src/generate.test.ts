import { describe, expect, it } from 'vitest';
import type { TimeConfiguration } from '@demandpro/domain';
import { fiscalYearStart, generateTimeMembers, isoYearStart, validateTime } from './index';
import { isoWeekday, monthOf, parseIsoDate, toDayNumber } from './dates';
import type { TimeMember } from './types';

const iso = (overrides: Partial<TimeConfiguration> = {}): TimeConfiguration => ({
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2020,
  horizonEndYear: 2032,
  ...overrides,
});

const fiscal = (
  type: 'fiscal_445' | 'fiscal_454' | 'fiscal_544',
  overrides: Partial<TimeConfiguration> = {},
): TimeConfiguration => ({
  type,
  weekStartDay: 1,
  fiscalYearStart: { month: 2, weekday: 6 },
  horizonStartYear: 2020,
  horizonEndYear: 2032,
  ...overrides,
});

const weeksOf = (members: TimeMember[], yearId: string) =>
  members.filter((m) => m.level === 'week' && m.id.startsWith(`${yearId}-`));

const monthWeekCounts = (members: TimeMember[], yearId: string): number[] =>
  members
    .filter((m) => m.level === 'month' && m.id.startsWith(`${yearId}-`))
    .map((m) => members.filter((w) => w.parentId === m.id).length);

describe('date helpers', () => {
  it('computes weekdays and parses ISO dates strictly', () => {
    expect(isoWeekday(toDayNumber(2026, 1, 1))).toBe(4);
    expect(isoWeekday(toDayNumber(2026, 1, 4))).toBe(7);
    expect(monthOf(toDayNumber(2026, 12, 31))).toBe(12);
    expect(parseIsoDate('2026-02-29')).toBeUndefined();
    expect(parseIsoDate('2024-02-29')).toBe(toDayNumber(2024, 2, 29));
    expect(parseIsoDate('nope')).toBeUndefined();
  });
});

describe('Gregorian ISO calendar', () => {
  const members = generateTimeMembers(iso());

  it('produces 53 weeks for 2026 and spans exactly 371 days', () => {
    const weeks = weeksOf(members, 'Y2026');
    expect(weeks).toHaveLength(53);
    expect(weeks[0]?.startDate).toBe('2025-12-29');
    expect(weeks[52]?.endDate).toBe('2027-01-03');
    expect(members.find((m) => m.id === 'Y2027')?.startDate).toBe('2027-01-04');
  });

  it('yields 53 weeks only in the known long years of 2020–2032', () => {
    const counts = Object.fromEntries(
      Array.from({ length: 13 }, (_, i) => [2020 + i, weeksOf(members, `Y${2020 + i}`).length]),
    );
    const long = Object.entries(counts)
      .filter(([, n]) => n === 53)
      .map(([y]) => Number(y));
    expect(long).toEqual([2020, 2026, 2032]);
    expect(Object.values(counts).every((n) => n === 52 || n === 53)).toBe(true);
  });

  it('follows the Thursday rule at year boundaries', () => {
    // 2025: Jan 1 is a Wednesday, so W01 starts Monday 2024-12-30 (Thursday Jan 2, 2025).
    expect(weeksOf(members, 'Y2025')[0]?.startDate).toBe('2024-12-30');
    expect(weeksOf(members, 'Y2025')[0]?.parentId).toBe('Y2025-M01');
    // 2027: Jan 1 is a Friday, so the week of Dec 28 2026 – Jan 3 2027 stays in 2026.
    expect(weeksOf(members, 'Y2026')[52]?.id).toBe('Y2026-W53');
    expect(weeksOf(members, 'Y2027')[0]?.startDate).toBe('2027-01-04');
  });

  it('assigns every week to the month containing its Thursday', () => {
    for (const week of members.filter((m) => m.level === 'week')) {
      const thursday = (parseIsoDate(week.startDate) ?? 0) + 3;
      const month = members.find((m) => m.id === week.parentId);
      expect(month?.id.slice(-2)).toBe(String(monthOf(thursday)).padStart(2, '0'));
      expect(isoWeekday(parseIsoDate(week.startDate) ?? 0)).toBe(1);
    }
  });

  it('places the 53rd week of 2026 in December', () => {
    expect(members.find((m) => m.id === 'Y2026-W53')?.parentId).toBe('Y2026-M12');
    expect(monthWeekCounts(members, 'Y2026').reduce((a, b) => a + b)).toBe(53);
  });

  it('gives each year 4 quarters, 12 months and weeks grouped under months', () => {
    const y = (level: string) =>
      members.filter((m) => m.level === level && m.id.startsWith('Y2024')).length;
    expect([y('quarter'), y('month')]).toEqual([4, 12]);
    expect(members.filter((m) => m.level === 'year')).toHaveLength(13);
  });

  it('supports Sunday week starts and keeps the Thursday rule', () => {
    const sunday = generateTimeMembers(iso({ weekStartDay: 7, horizonStartYear: 2026 }));
    const first = weeksOf(sunday, 'Y2026')[0];
    expect(first?.startDate).toBe('2025-12-28');
    expect(isoWeekday(parseIsoDate(first?.startDate ?? '') ?? 0)).toBe(7);
    expect(isoYearStart(2026, 7)).toBe(toDayNumber(2025, 12, 28));
    expect(validateTime(sunday)).toEqual([]);
  });

  it('names and codes periods deterministically', () => {
    const byId = (id: string) => members.find((m) => m.id === id);
    expect(byId('Y2026')).toMatchObject({ name: '2026', level: 'year', levelIndex: 0 });
    expect(byId('Y2026')?.parentId).toBeUndefined();
    expect(byId('Y2026-Q1')).toMatchObject({ name: 'Q1 2026', parentId: 'Y2026' });
    expect(byId('Y2026-M02')).toMatchObject({ name: 'Feb 2026', parentId: 'Y2026-Q1' });
    expect(byId('Y2026-W05')).toMatchObject({ name: '2026-W05', isLeaf: true, code: 'Y2026-W05' });
    expect(byId('Y2026')?.isLeaf).toBe(false);
  });

  it('is valid and deterministic', () => {
    expect(validateTime(members)).toEqual([]);
    expect(generateTimeMembers(iso())).toEqual(members);
  });
});

describe.each([
  ['fiscal_445', [4, 4, 5]],
  ['fiscal_454', [4, 5, 4]],
  ['fiscal_544', [5, 4, 4]],
] as const)('%s calendar', (type, pattern) => {
  const config = fiscal(type);
  const members = generateTimeMembers(config);

  it('is valid across 2020–2032', () => {
    expect(validateTime(members)).toEqual([]);
  });

  it('starts each fiscal year on the first configured weekday on or after the start month', () => {
    for (let year = 2020; year <= 2032; year++) {
      const start = fiscalYearStart(year, 2, 6);
      expect(isoWeekday(start)).toBe(6);
      expect(start - toDayNumber(year, 2, 1)).toBeGreaterThanOrEqual(0);
      expect(start - toDayNumber(year, 2, 1)).toBeLessThan(7);
      expect(members.find((m) => m.id === `Y${year}`)?.startDate).toBe(
        new Date(start * 86_400_000).toISOString().slice(0, 10),
      );
    }
  });

  it('follows the week pattern in 52-week years and adds the 53rd week to the last month', () => {
    let longYears = 0;
    for (let year = 2020; year <= 2032; year++) {
      const counts = monthWeekCounts(members, `Y${year}`);
      const total = counts.reduce((a, b) => a + b);
      expect(counts).toHaveLength(12);
      const expected = [...pattern, ...pattern, ...pattern, ...pattern] as number[];
      if (total === 53) {
        longYears++;
        expected[11] = (expected[11] ?? 0) + 1;
      } else {
        expect(total).toBe(52);
      }
      expect(counts).toEqual(expected);
    }
    expect(longYears).toBeGreaterThan(0);
  });

  it('has 13-week quarters except a 14-week fourth quarter in 53-week years', () => {
    for (let year = 2020; year <= 2032; year++) {
      const weeks = weeksOf(members, `Y${year}`).length;
      const quarters = members.filter((m) => m.level === 'quarter' && m.id.startsWith(`Y${year}-`));
      const sizes = quarters.map(
        (q) =>
          weeksOf(members, `Y${year}`).filter((w) => {
            const month = members.find((m) => m.id === w.parentId);
            return month?.parentId === q.id;
          }).length,
      );
      expect(sizes).toEqual([13, 13, 13, weeks === 53 ? 14 : 13]);
    }
  });

  it('keeps weeks seven days long, contiguous and on the configured weekday', () => {
    const weeks = members.filter((m) => m.level === 'week');
    weeks.forEach((week, i) => {
      const start = parseIsoDate(week.startDate) ?? 0;
      expect(isoWeekday(start)).toBe(6);
      expect((parseIsoDate(week.endDate) ?? 0) - start).toBe(6);
      const next = weeks[i + 1];
      if (next) expect(parseIsoDate(next.startDate)).toBe(start + 7);
    });
  });

  it('labels periods as fiscal years', () => {
    expect(members.find((m) => m.id === 'Y2026')?.name).toBe('FY2026');
    expect(members.find((m) => m.id === 'Y2026-M03')?.name).toBe('FY2026 P03');
    expect(members.find((m) => m.id === 'Y2026-W01')?.name).toBe('FY2026 W01');
  });
});

describe('fiscal year start variants', () => {
  it('supports a January start on Sunday and a July start on Monday', () => {
    for (const start of [
      { month: 1, weekday: 7 },
      { month: 7, weekday: 1 },
      { month: 10, weekday: 3 },
    ]) {
      const members = generateTimeMembers(fiscal('fiscal_445', { fiscalYearStart: start }));
      expect(validateTime(members)).toEqual([]);
      const first = members.find((m) => m.id === 'Y2026');
      expect(isoWeekday(parseIsoDate(first?.startDate ?? '') ?? 0)).toBe(start.weekday);
    }
  });

  it('requires a fiscal start for fiscal calendars', () => {
    expect(() =>
      generateTimeMembers({
        type: 'fiscal_445',
        weekStartDay: 1,
        horizonStartYear: 2026,
        horizonEndYear: 2026,
      }),
    ).toThrow(/fiscalYearStart/);
  });

  it('rejects an invalid configuration', () => {
    expect(() => generateTimeMembers(iso({ horizonEndYear: 2000 }))).toThrow(/horizonEndYear/);
  });
});

describe('additive regeneration', () => {
  it.each([
    ['gregorian_iso', iso({ horizonStartYear: 2024, horizonEndYear: 2026 })],
    ['fiscal_445', fiscal('fiscal_445', { horizonStartYear: 2024, horizonEndYear: 2026 })],
    ['fiscal_544', fiscal('fiscal_544', { horizonStartYear: 2024, horizonEndYear: 2026 })],
  ])('keeps every prior %s member byte-identical when the horizon is extended', (_name, base) => {
    const before = generateTimeMembers(base);
    const after = generateTimeMembers({ ...base, horizonStartYear: 2022, horizonEndYear: 2030 });
    const afterById = new Map(after.map((m) => [m.id, m]));
    for (const member of before) {
      expect(JSON.stringify(afterById.get(member.id))).toBe(JSON.stringify(member));
    }
    expect(after.length).toBeGreaterThan(before.length);
    expect(validateTime(after)).toEqual([]);
  });

  it('only appends when extending the end of the horizon', () => {
    const base = iso({ horizonStartYear: 2024, horizonEndYear: 2025 });
    const before = generateTimeMembers(base);
    const after = generateTimeMembers({ ...base, horizonEndYear: 2027 });
    expect(after.slice(0, before.length)).toEqual(before);
  });
});

describe('closed-through status', () => {
  const members = generateTimeMembers(
    iso({ horizonStartYear: 2025, horizonEndYear: 2026, closedThrough: '2026-01-11' }),
  );
  const status = (id: string) => members.find((m) => m.id === id)?.status;

  it('closes periods that end on or before the date', () => {
    expect(status('Y2025-W52')).toBe('closed');
    expect(status('Y2026-W01')).toBe('closed');
    expect(status('Y2026-W02')).toBe('closed'); // ends exactly on 2026-01-11
    expect(status('Y2026-W03')).toBe('open');
    expect(status('Y2025')).toBe('closed');
    expect(status('Y2025-Q4')).toBe('closed');
  });

  it('keeps periods open when they only partly precede the date', () => {
    expect(status('Y2026')).toBe('open');
    expect(status('Y2026-Q1')).toBe('open');
    expect(status('Y2026-M01')).toBe('open');
  });

  it('leaves everything open without a closed-through date', () => {
    const open = generateTimeMembers(iso({ horizonStartYear: 2025, horizonEndYear: 2025 }));
    expect(open.every((m) => m.status === 'open')).toBe(true);
  });

  it('closes everything when the date is past the horizon', () => {
    const all = generateTimeMembers(
      iso({ horizonStartYear: 2025, horizonEndYear: 2025, closedThrough: '2030-01-01' }),
    );
    expect(all.every((m) => m.status === 'closed')).toBe(true);
  });
});
