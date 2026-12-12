import { useSyncExternalStore } from 'react';
import { browserStorage } from '../worksheet/storage';

/** The sidebar shows at most this many recently opened worksheets (UI spec 3.1). */
export const MAX_RECENT_WORKSHEETS = 8;
export const RECENT_WORKSHEETS_KEY = 'demandpro:recent-worksheets:v1';

const listeners = new Set<() => void>();
let cached: { text: string | null; ids: readonly string[] } = { text: null, ids: [] };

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

/** Records that a worksheet was opened: it moves to the front and the list is capped. */
export function recordWorksheetOpened(worksheetId: string): void {
  const current = readRecentWorksheets();
  if (current[0] === worksheetId) {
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
    if (event.key === RECENT_WORKSHEETS_KEY) {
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
