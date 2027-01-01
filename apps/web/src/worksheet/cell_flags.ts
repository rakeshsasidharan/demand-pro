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
