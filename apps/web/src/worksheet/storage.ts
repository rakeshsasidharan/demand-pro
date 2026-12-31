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
 * The persisted view state of a worksheet grouped by attributes, keyed by the worksheet and a hash
 * of its row attributes (tech spec §10.1, §4.6): when the rows change, the saved paths no longer
 * match, so the view starts from the worksheet's default instead.
 */
export function attributeViewStateKey(
  worksheetId: string,
  rows: readonly { readonly dimensionId: string; readonly attributeId: string }[],
): string {
  // FNV-1a over the rows in order; a key only needs to change when the rows do.
  let hash = 0x811c9dc5;
  const text = rows.map((row) => `${row.dimensionId}:${row.attributeId}`).join('|');
  for (let at = 0; at < text.length; at += 1) {
    hash ^= text.charCodeAt(at);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `demandpro:worksheet-view:v2:${worksheetId}:${hash.toString(36)}`;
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
