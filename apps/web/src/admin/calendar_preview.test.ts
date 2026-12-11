import { generateTimeMembers } from '@demandpro/calendar';
import type { TimeConfiguration } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { previewCalendar, summarizeCalendar } from './calendar_preview';

const ISO: TimeConfiguration = {
  type: 'gregorian_iso',
  weekStartDay: 1,
  horizonStartYear: 2024,
  horizonEndYear: 2027,
};

describe('summarizeCalendar', () => {
  it('matches the generator output: weeks, years and their boundaries', () => {
    const members = generateTimeMembers(ISO);
    const preview = summarizeCalendar(members);
    const weeks = members.filter((member) => member.level === 'week');
    expect(preview.weekCount).toBe(weeks.length);
    expect(preview.firstWeeks[0]).toEqual(weeks[0]);
    expect(preview.lastWeeks.at(-1)).toEqual(weeks.at(-1));
    const years = members.filter((member) => member.level === 'year');
    expect(preview.years.map((year) => [year.id, year.startDate, year.endDate])).toEqual(
      years.map((year) => [year.id, year.startDate, year.endDate]),
    );
    expect(preview.years.reduce((total, year) => total + year.weeks, 0)).toBe(weeks.length);
  });

  it('flags the 53-week ISO years and only those', () => {
    const { years } = summarizeCalendar(
      generateTimeMembers({ ...ISO, horizonStartYear: 2019, horizonEndYear: 2027 }),
    );
    const long = years.filter((year) => year.longYear).map((year) => year.id);
    // ISO years with 53 weeks in this range: 2020 and 2026.
    expect(long).toEqual(['Y2020', 'Y2026']);
    expect(years.filter((year) => !year.longYear).every((year) => year.weeks === 52)).toBe(true);
  });

  it('counts weeks for fiscal calendars from the same members', () => {
    const config: TimeConfiguration = {
      type: 'fiscal_445',
      fiscalYearStart: { month: 2, weekday: 7 },
      weekStartDay: 7,
      horizonStartYear: 2023,
      horizonEndYear: 2026,
    };
    const { years, weekCount } = summarizeCalendar(generateTimeMembers(config));
    expect(years).toHaveLength(4);
    expect(years.every((year) => year.weeks === 52 || year.weeks === 53)).toBe(true);
    expect(years.reduce((total, year) => total + year.weeks, 0)).toBe(weekCount);
  });
});

describe('previewCalendar', () => {
  it('returns a preview for a valid draft', () => {
    const result = previewCalendar(ISO);
    expect(result.ok).toBe(true);
  });

  it('lists the problems of an invalid draft instead of throwing', () => {
    const result = previewCalendar({ ...ISO, horizonEndYear: 2020 });
    expect(result).toEqual({
      ok: false,
      problems: ['horizonEndYear: horizonEndYear must not be before horizonStartYear'],
    });
  });

  it('rejects a fiscal calendar without its start rule', () => {
    const result = previewCalendar({ ...ISO, type: 'fiscal_445' });
    expect(result.ok).toBe(false);
  });

  it('rejects non-numeric years', () => {
    expect(previewCalendar({ ...ISO, horizonStartYear: Number.NaN }).ok).toBe(false);
  });
});
