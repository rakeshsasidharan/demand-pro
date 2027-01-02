import type { AttributeCellDetail, CellChangeStamp } from '@demandpro/domain';

/**
 * The `cellFlags` bits of `POST /cells/query` (tech spec §8.3): bit 1 some leaf in the cell's
 * scope is overridden, 2 every leaf is, 4 some leaf is held, 8 every leaf is. The bits are the
 * server's answer; nothing here decides what an override or a hold is.
 */
export const FLAG_SOME_OVERRIDDEN = 1;
export const FLAG_ALL_OVERRIDDEN = 2;
export const FLAG_SOME_HELD = 4;
export const FLAG_ALL_HELD = 8;

/** How much of a cell's scope carries a marker: none of it, some of it or all of it. */
export type Coverage = 'none' | 'some' | 'all';

export function overrideCoverage(flags: number): Coverage {
  if ((flags & FLAG_ALL_OVERRIDDEN) !== 0) {
    return 'all';
  }
  return (flags & FLAG_SOME_OVERRIDDEN) !== 0 ? 'some' : 'none';
}

export function holdCoverage(flags: number): Coverage {
  if ((flags & FLAG_ALL_HELD) !== 0) {
    return 'all';
  }
  return (flags & FLAG_SOME_HELD) !== 0 ? 'some' : 'none';
}

/**
 * The words that describe a cell's markers and lock in its accessible name (UI spec §7), for
 * example `['overridden', 'held']` or `['partly overridden', 'locked']`.
 */
export function stateWords(flags: number, locked: boolean): string[] {
  const words: string[] = [];
  const override = overrideCoverage(flags);
  if (override !== 'none') {
    words.push(override === 'all' ? 'overridden' : 'partly overridden');
  }
  const hold = holdCoverage(flags);
  if (hold !== 'none') {
    words.push(hold === 'all' ? 'held' : 'partly held');
  }
  if (locked) {
    words.push('locked');
  }
  return words;
}

/**
 * The tooltip lines of a cell's markers (UI spec §4.4). The flags say how much of the scope is
 * overridden or held, not by whom or why: the history sheet has that.
 */
export function markerTitles(flags: number, valueText: string, aggregate: boolean): string[] {
  const titles: string[] = [];
  const override = overrideCoverage(flags);
  if (override === 'all') {
    titles.push(aggregate ? 'Every cell below is overridden' : `Override: ${valueText}`);
  } else if (override === 'some') {
    titles.push('Some cells below are overridden');
  }
  const hold = holdCoverage(flags);
  if (hold === 'all') {
    titles.push(
      aggregate ? 'Every cell below is held: excluded from spreads' : 'Held: excluded from spreads',
    );
  } else if (hold === 'some') {
    titles.push('Some cells below are held');
  }
  return titles;
}

/** How a detail tooltip writes numbers and dates; the grid supplies the measure's format. */
export interface DetailFormat {
  readonly number: (value: number | null) => string;
  readonly date: (iso: string) => string;
}

function stampText(stamp: CellChangeStamp | undefined, format: DetailFormat): string[] {
  if (stamp === undefined) {
    return [];
  }
  return [
    ...(stamp.user === null ? [] : [stamp.user]),
    ...(stamp.at === null ? [] : [format.date(stamp.at)]),
    ...(stamp.reasonName === null || stamp.reasonName === undefined ? [] : [stamp.reasonName]),
  ];
}

/** "+13.6%" or "-2.0%" from the baseline; undefined when there is no baseline to compare with. */
export function percentChange(value: number | null, baseline: number | null): string | undefined {
  if (value === null || baseline === null || baseline === 0) {
    return undefined;
  }
  const change = ((value - baseline) / Math.abs(baseline)) * 100;
  const text = Math.abs(change).toFixed(1);
  return `${change < 0 ? '-' : '+'}${text}%`;
}

/**
 * The tooltip lines of a cell's markers with the detail the server sent (UI spec §4.4):
 * "Override: 1,250 (baseline 1,100, +13.6%) · Rakesh · 12 Dec · Promotion" for a cell whose
 * leaves are all overridden, "Overrides on 4 of 26 cells" for some of them, "Held: excluded from
 * spreads · Rakesh · 12 Dec" and "4 of 26 cells held". The counts and the wording of a single
 * cell come from the server's answer; nothing here decides what an override is.
 */
export function detailTitles(detail: AttributeCellDetail, format: DetailFormat): string[] {
  const titles: string[] = [];
  const { leafCount, overriddenCount, heldCount } = detail;
  if (overriddenCount > 0) {
    if (overriddenCount >= leafCount) {
      const change = percentChange(detail.value, detail.baseline ?? null);
      const comparison =
        detail.baseline === undefined
          ? ''
          : ` (baseline ${format.number(detail.baseline)}${change === undefined ? '' : `, ${change}`})`;
      titles.push(
        [
          `Override: ${format.number(detail.value)}${comparison}`,
          ...stampText(detail.override, format),
        ].join(' · '),
      );
    } else {
      titles.push(
        [
          `Overrides on ${overriddenCount} of ${leafCount} cells`,
          ...stampText(detail.override, format),
        ].join(' · '),
      );
    }
  }
  if (heldCount > 0) {
    if (heldCount >= leafCount) {
      titles.push(['Held: excluded from spreads', ...stampText(detail.hold, format)].join(' · '));
    } else {
      titles.push(
        [`${heldCount} of ${leafCount} cells held`, ...stampText(detail.hold, format)].join(' · '),
      );
    }
  }
  return titles;
}
