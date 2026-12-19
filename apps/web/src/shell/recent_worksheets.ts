import { useSyncExternalStore } from 'react';
import { browserStorage } from '../worksheet/storage';

/** The sidebar shows at most this many recently opened worksheets (UI spec 3.1). */
export const MAX_RECENT_WORKSHEETS = 8;
export const RECENT_WORKSHEETS_KEY = 'demandpro:recent-worksheets:v1';
/** When each worksheet was last opened, for the worksheet list (UI spec §10.10). */
export const OPENED_AT_KEY = 'demandpro:worksheet-opened-at:v1';
/** Opening times are kept for this many worksheets, the most recent first. */
export const MAX_OPENED_AT = 200;

const listeners = new Set<() => void>();
let cached: { text: string | null; ids: readonly string[] } = { text: null, ids: [] };
let cachedOpened: { text: string | null; times: Readonly<Record<string, string>> } = {
  text: null,
  times: {},
};

function parse(text: string | null): readonly string[] {
  if (text === null) {
    return [];
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (!Array.isArray(raw)) {
      return [];
    }
    const ids = raw.filter((item): item is string => typeof item === 'string' && item !== '');
    return [...new Set(ids)].slice(0, MAX_RECENT_WORKSHEETS);
  } catch {
    return [];
  }
}

/** Worksheet ids, most recently opened first. */
export function readRecentWorksheets(): readonly string[] {
  let text: string | null;
  try {
    text = browserStorage()?.getItem(RECENT_WORKSHEETS_KEY) ?? null;
  } catch {
    text = null;
  }
  // The same array object is returned while the stored text is unchanged, as
  // `useSyncExternalStore` requires.
  if (text !== cached.text) {
    cached = { text, ids: parse(text) };
  }
  return cached.ids;
}

function parseOpened(text: string | null): Readonly<Record<string, string>> {
  if (text === null) {
    return {};
  }
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(raw).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && !Number.isNaN(Date.parse(entry[1])),
      ),
    );
  } catch {
    return {};
  }
}

/** When each worksheet was last opened in this browser, as ISO timestamps by worksheet id. */
export function readWorksheetOpenedAt(): Readonly<Record<string, string>> {
  let text: string | null;
  try {
    text = browserStorage()?.getItem(OPENED_AT_KEY) ?? null;
  } catch {
    text = null;
  }
  if (text !== cachedOpened.text) {
    cachedOpened = { text, times: parseOpened(text) };
  }
  return cachedOpened.times;
}

function recordOpenedAt(worksheetId: string, now: Date): void {
  const next = Object.entries({ ...readWorksheetOpenedAt(), [worksheetId]: now.toISOString() })
    .sort((a, b) => b[1].localeCompare(a[1]))
    .slice(0, MAX_OPENED_AT);
  const text = JSON.stringify(Object.fromEntries(next));
  try {
    browserStorage()?.setItem(OPENED_AT_KEY, text);
  } catch {
    // Storage is full or blocked: the time is simply not remembered.
    cachedOpened = { text, times: Object.fromEntries(next) };
  }
}

/**
 * Records that a worksheet was opened: its opening time is stored, and it moves to the front of
 * the recent list, which is capped.
 */
export function recordWorksheetOpened(worksheetId: string, now: Date = new Date()): void {
  recordOpenedAt(worksheetId, now);
  const current = readRecentWorksheets();
  if (current[0] === worksheetId) {
    listeners.forEach((listener) => listener());
    return;
  }
  const next = [worksheetId, ...current.filter((id) => id !== worksheetId)].slice(
    0,
    MAX_RECENT_WORKSHEETS,
  );
  try {
    browserStorage()?.setItem(RECENT_WORKSHEETS_KEY, JSON.stringify(next));
  } catch {
    // Storage is full or blocked: the list simply is not remembered.
    cached = { text: JSON.stringify(next), ids: next };
  }
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === RECENT_WORKSHEETS_KEY || event.key === OPENED_AT_KEY) {
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useRecentWorksheetIds(): readonly string[] {
  return useSyncExternalStore(subscribe, readRecentWorksheets, () => []);
}

export function useWorksheetOpenedAt(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribe, readWorksheetOpenedAt, () => ({}));
}
