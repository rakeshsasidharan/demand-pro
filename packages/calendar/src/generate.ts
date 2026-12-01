import { TimeConfigurationSchema, type TimeConfiguration } from '@demandpro/domain';
import { formatIsoDate, isoWeekday, monthOf, toDayNumber } from './dates';
import { TIME_LEVELS, type PeriodStatus, type TimeLevelKey, type TimeMember } from './types';

const MONTH_ABBREVIATIONS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

/** Weeks per month within each 13-week quarter. */
const FISCAL_PATTERNS = {
  fiscal_445: [4, 4, 5],
  fiscal_454: [4, 5, 4],
  fiscal_544: [5, 4, 4],
} as const;

const pad = (value: number): string => String(value).padStart(2, '0');

interface WeekSpan {
  /** Day number of the first day. */
  start: number;
  /** Month (1–12) of the fiscal or calendar year this week belongs to. */
  month: number;
}

/** First day of ISO week-year `year`: the week holding that year's first Thursday. */
export function isoYearStart(year: number, weekStartDay: 1 | 7): number {
  const jan1 = toDayNumber(year, 1, 1);
  const thursday = jan1 + ((4 - isoWeekday(jan1) + 7) % 7);
  return thursday - (weekStartDay === 1 ? 3 : 4);
}

/** First day of fiscal year `year`: the first `weekday` on or after the 1st of `month`. */
export function fiscalYearStart(year: number, month: number, weekday: number): number {
  const first = toDayNumber(year, month, 1);
  return first + ((weekday - isoWeekday(first) + 7) % 7);
}

function yearStart(config: TimeConfiguration, year: number): number {
  if (config.type === 'gregorian_iso') return isoYearStart(year, config.weekStartDay);
  const start = config.fiscalYearStart;
  if (!start) throw new RangeError('fiscalYearStart is required for fiscal calendars');
  return fiscalYearStart(year, start.month, start.weekday);
}

function weekSpans(config: TimeConfiguration, year: number): WeekSpan[] {
  const start = yearStart(config, year);
  const weekCount = (yearStart(config, year + 1) - start) / 7;
  if (!Number.isInteger(weekCount) || (weekCount !== 52 && weekCount !== 53)) {
    throw new RangeError(`year ${year} has ${weekCount} weeks; expected 52 or 53`);
  }

  if (config.type === 'gregorian_iso') {
    const thursdayOffset = config.weekStartDay === 1 ? 3 : 4;
    return Array.from({ length: weekCount }, (_, i) => {
      const weekStart = start + i * 7;
      return { start: weekStart, month: monthOf(weekStart + thursdayOffset) };
    });
  }

  const pattern = FISCAL_PATTERNS[config.type];
  const monthWeeks = [...pattern, ...pattern, ...pattern, ...pattern] as number[];
  if (weekCount === 53) monthWeeks[11] = (monthWeeks[11] ?? 0) + 1;
  const spans: WeekSpan[] = [];
  monthWeeks.forEach((weeks, monthIndex) => {
    for (let i = 0; i < weeks; i++) {
      spans.push({ start: start + spans.length * 7, month: monthIndex + 1 });
    }
  });
  return spans;
}

interface Names {
  year: (year: number) => string;
  quarter: (year: number, quarter: number) => string;
  month: (year: number, month: number) => string;
  week: (year: number, week: number) => string;
}

function namesFor(config: TimeConfiguration): Names {
  if (config.type === 'gregorian_iso') {
    return {
      year: (y) => String(y),
      quarter: (y, q) => `Q${q} ${y}`,
      month: (y, m) => `${MONTH_ABBREVIATIONS[m - 1]} ${y}`,
      week: (y, w) => `${y}-W${pad(w)}`,
    };
  }
  return {
    year: (y) => `FY${y}`,
    quarter: (y, q) => `FY${y} Q${q}`,
    month: (y, m) => `FY${y} P${pad(m)}`,
    week: (y, w) => `FY${y} W${pad(w)}`,
  };
}

/**
 * Generates the time dimension, Year → Quarter → Month → Week, for the
 * horizon of `config`. Output is ordered chronologically with each parent
 * before its children.
 *
 * Ids and sort orders are derived from the period itself (never from its
 * position in the horizon), so extending the horizon only ever appends or
 * prepends members and leaves every existing id byte-identical (D16).
 *
 * Years are the top of the generated hierarchy and have no parent; the system
 * root "All" is added by the model layer.
 */
export function generateTimeMembers(input: TimeConfiguration): TimeMember[] {
  const config = TimeConfigurationSchema.parse(input);
  const closedThrough =
    config.closedThrough === undefined
      ? undefined
      : toDayNumber(
          Number(config.closedThrough.slice(0, 4)),
          Number(config.closedThrough.slice(5, 7)),
          Number(config.closedThrough.slice(8, 10)),
        );
  const names = namesFor(config);
  const statusOf = (endDay: number): PeriodStatus =>
    closedThrough !== undefined && endDay <= closedThrough ? 'closed' : 'open';

  const members: TimeMember[] = [];
  const push = (
    level: TimeLevelKey,
    id: string,
    name: string,
    parentId: string | undefined,
    startDay: number,
    endDay: number,
    sortOrder: number,
  ): void => {
    const levelIndex = TIME_LEVELS.findIndex((l) => l.key === level);
    members.push({
      id,
      code: id,
      name,
      level,
      levelIndex,
      ...(parentId === undefined ? {} : { parentId }),
      startDate: formatIsoDate(startDay),
      endDate: formatIsoDate(endDay),
      sortOrder,
      status: statusOf(endDay),
      isLeaf: level === 'week',
    });
  };

  for (let year = config.horizonStartYear; year <= config.horizonEndYear; year++) {
    const weeks = weekSpans(config, year);
    const yearId = `Y${year}`;
    const yearEnd = yearStart(config, year + 1) - 1;
    push('year', yearId, names.year(year), undefined, yearStart(config, year), yearEnd, year);

    for (let quarter = 1; quarter <= 4; quarter++) {
      const quarterWeeks = weeks.filter((w) => Math.ceil(w.month / 3) === quarter);
      const quarterId = `${yearId}-Q${quarter}`;
      const first = quarterWeeks[0];
      const last = quarterWeeks[quarterWeeks.length - 1];
      if (!first || !last) throw new RangeError(`${quarterId} has no weeks`);
      push(
        'quarter',
        quarterId,
        names.quarter(year, quarter),
        yearId,
        first.start,
        last.start + 6,
        year * 10 + quarter,
      );

      for (let month = quarter * 3 - 2; month <= quarter * 3; month++) {
        const monthWeeks = weeks.filter((w) => w.month === month);
        const monthFirst = monthWeeks[0];
        const monthLast = monthWeeks[monthWeeks.length - 1];
        if (!monthFirst || !monthLast)
          throw new RangeError(`${yearId}-M${pad(month)} has no weeks`);
        const monthId = `${yearId}-M${pad(month)}`;
        push(
          'month',
          monthId,
          names.month(year, month),
          quarterId,
          monthFirst.start,
          monthLast.start + 6,
          year * 100 + month,
        );
        for (const week of monthWeeks) {
          const weekNumber = weeks.indexOf(week) + 1;
          push(
            'week',
            `${yearId}-W${pad(weekNumber)}`,
            names.week(year, weekNumber),
            monthId,
            week.start,
            week.start + 6,
            year * 100 + weekNumber,
          );
        }
      }
    }
  }
  return members;
}
