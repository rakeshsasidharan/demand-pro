import { useCallback, useEffect, useRef, useState } from 'react';
import type { CellAddress } from './interaction_store';

/**
 * Loads the tooltip lines of a marked cell once the pointer or keyboard has rested on it (UI
 * spec §4.4, #278). Cells that are scrolled past are never asked about: only a hover or focus
 * that lasts `DETAIL_DELAY_MS` starts a request, and a cell asked about once is kept until its
 * value or markers change.
 */
export type CellDetailLoader = (cell: CellAddress) => Promise<readonly string[]> | undefined;

/** How long a cell must be hovered or focused before its detail is requested. */
export const DETAIL_DELAY_MS = 250;
/** Cells whose detail is kept; the oldest go first. */
export const DETAIL_CACHE_SIZE = 200;

interface Entry {
  /** The cell's flags and text when the detail was read; a change makes the entry stale. */
  readonly stamp: string;
  readonly lines: readonly string[];
}

const EMPTY: ReadonlyMap<string, Entry> = new Map();

const keyOf = (cell: CellAddress): string => `${cell.rowKey}\u0000${cell.columnKey}`;

export interface CellDetails {
  /** The detail lines of a cell, or undefined while they are unknown or stale. */
  linesOf(cell: CellAddress, stamp: string): readonly string[] | undefined;
  /** The pointer or focus is on a marked cell: asks for its detail after a short rest. */
  probe(cell: CellAddress, stamp: string): void;
  /** The pointer or focus left: a request that has not started is dropped. */
  cancel(): void;
}

export function useCellDetails(load: CellDetailLoader | undefined): CellDetails {
  // What was kept belongs to the loader that read it: a new loader is a new worksheet, scenario
  // or row set, and what the old one read no longer describes the cells.
  const [kept, setKept] = useState<{
    readonly owner: CellDetailLoader | undefined;
    readonly entries: ReadonlyMap<string, Entry>;
  }>({ owner: load, entries: new Map() });
  const entries = kept.owner === load ? kept.entries : EMPTY;
  const entriesRef = useRef(entries);
  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const asked = useRef(new Set<string>());
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  const cancel = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  useEffect(() => cancel, [cancel]);
  useEffect(() => {
    asked.current.clear();
  }, [load]);

  const probe = useCallback(
    (cell: CellAddress, stamp: string) => {
      cancel();
      const key = keyOf(cell);
      if (loadRef.current === undefined || entriesRef.current.get(key)?.stamp === stamp) {
        return;
      }
      const requestKey = `${key}\u0000${stamp}`;
      timer.current = setTimeout(() => {
        timer.current = undefined;
        if (asked.current.has(requestKey)) {
          return;
        }
        const owner = loadRef.current;
        const pending = owner?.(cell);
        if (pending === undefined) {
          return;
        }
        asked.current.add(requestKey);
        void pending.then(
          (lines) => {
            setKept((previous) => {
              const next = new Map(previous.owner === owner ? previous.entries : EMPTY);
              next.delete(key);
              next.set(key, { stamp, lines });
              while (next.size > DETAIL_CACHE_SIZE) {
                next.delete(next.keys().next().value as string);
              }
              return { owner, entries: next };
            });
          },
          // The tooltip keeps the flags' wording; a later hover asks again.
          () => asked.current.delete(requestKey),
        );
      }, DETAIL_DELAY_MS);
    },
    [cancel],
  );

  // Changes with the entries, so the cells that read it repaint when a detail arrives.
  const linesOf = useCallback(
    (cell: CellAddress, stamp: string) => {
      const entry = entries.get(keyOf(cell));
      return entry?.stamp === stamp ? entry.lines : undefined;
    },
    [entries],
  );

  return { linesOf, probe, cancel };
}
