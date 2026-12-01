/**
 * Calendar-day arithmetic on UTC day numbers (days since 1970-01-01), so that
 * generation never depends on the host time zone or daylight saving.
 */
const MS_PER_DAY = 86_400_000;

export function toDayNumber(year: number, month: number, day: number): number {
  return Math.round(Date.UTC(year, month - 1, day) / MS_PER_DAY);
}

export function parseIsoDate(value: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const dayNumber = toDayNumber(year, month, day);
  return formatIsoDate(dayNumber) === value ? dayNumber : undefined;
}

export function formatIsoDate(dayNumber: number): string {
  return new Date(dayNumber * MS_PER_DAY).toISOString().slice(0, 10);
}

/** ISO weekday: 1 = Monday … 7 = Sunday. */
export function isoWeekday(dayNumber: number): number {
  return ((((dayNumber + 3) % 7) + 7) % 7) + 1;
}

/** Calendar month (1–12) of a day number. */
export function monthOf(dayNumber: number): number {
  return new Date(dayNumber * MS_PER_DAY).getUTCMonth() + 1;
}

export function yearOf(dayNumber: number): number {
  return new Date(dayNumber * MS_PER_DAY).getUTCFullYear();
}
