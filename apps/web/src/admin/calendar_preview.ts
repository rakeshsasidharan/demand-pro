import { generateTimeMembers, type TimeMember } from '@demandpro/calendar';
import { UpdateTimeConfigurationSchema, type TimeConfiguration } from '@demandpro/domain';

export interface YearSummary {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  weeks: number;
  /** A 53-week year (the leap week of ISO and fiscal calendars). */
  longYear: boolean;
}

export interface CalendarPreview {
  years: YearSummary[];
  firstWeeks: TimeMember[];
  lastWeeks: TimeMember[];
  weekCount: number;
}

export const PREVIEW_WEEKS = 4;

/** Summarises generated members: one row per year plus the first and last weeks of the horizon. */
export function summarizeCalendar(members: readonly TimeMember[]): CalendarPreview {
  const weeksByYear = new Map<string, number>();
  const quarterYear = new Map<string, string>();
  const monthYear = new Map<string, string>();
  for (const member of members) {
    if (member.level === 'quarter' && member.parentId !== undefined) {
      quarterYear.set(member.id, member.parentId);
    } else if (member.level === 'month' && member.parentId !== undefined) {
      monthYear.set(member.id, quarterYear.get(member.parentId) ?? '');
    } else if (member.level === 'week' && member.parentId !== undefined) {
      const year = monthYear.get(member.parentId) ?? '';
      weeksByYear.set(year, (weeksByYear.get(year) ?? 0) + 1);
    }
  }
  const weeks = members.filter((member) => member.level === 'week');
  const years = members
    .filter((member) => member.level === 'year')
    .map((year) => {
      const count = weeksByYear.get(year.id) ?? 0;
      return {
        id: year.id,
        name: year.name,
        startDate: year.startDate,
        endDate: year.endDate,
        weeks: count,
        longYear: count === 53,
      };
    });
  return {
    years,
    firstWeeks: weeks.slice(0, PREVIEW_WEEKS),
    lastWeeks: weeks.slice(-PREVIEW_WEEKS),
    weekCount: weeks.length,
  };
}

export type PreviewResult =
  { ok: true; preview: CalendarPreview } | { ok: false; problems: string[] };

/** Validates a draft configuration and generates its calendar with the same generator the server uses. */
export function previewCalendar(draft: unknown): PreviewResult {
  const parsed = UpdateTimeConfigurationSchema.safeParse(draft);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((issue) =>
        issue.path.length === 0 ? issue.message : `${issue.path.join('.')}: ${issue.message}`,
      ),
    };
  }
  try {
    return { ok: true, preview: summarizeCalendar(generateTimeMembers(parsed.data)) };
  } catch (error) {
    return { ok: false, problems: [error instanceof Error ? error.message : 'Invalid calendar'] };
  }
}

export type { TimeConfiguration };
