/** The part of `Storage` the view-state persistence uses. */
export interface ViewStateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The persisted view state of one worksheet. The version in the key lets a format change start clean. */
export function viewStateKey(worksheetId: string): string {
  return `demandpro:worksheet-view:v1:${worksheetId}`;
}

/**
 * The browser's `localStorage`, or `undefined` when it is missing or throws on access (private
 * windows, blocked site data). Callers treat `undefined` as "nothing is persisted".
 */
export function browserStorage(): ViewStateStorage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** An in-memory storage, for tests and as a stand-in where the browser offers none. */
export function createMemoryStorage(initial: Record<string, string> = {}): ViewStateStorage {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}
