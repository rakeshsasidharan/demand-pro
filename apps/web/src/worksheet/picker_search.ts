/** Picker rows rendered at most; the rest are counted, so large lists stay fast (UI spec §4.1). */
export const PICKER_LIMIT = 100;

/** What a searchable picker lists: a value with its label and code. */
export interface PickerItem {
  readonly id: string;
  readonly label: string;
  readonly code: string;
}

export interface PickerMatches<T extends PickerItem> {
  /** The first matches in list order, at most the limit. */
  readonly items: readonly T[];
  /** Every match, rendered or not. */
  readonly total: number;
}

/** Lower-cased label and code per item, built once per list. */
const KEYS = new WeakMap<readonly PickerItem[], { label: string; code: string }[]>();

function keysOf(items: readonly PickerItem[]): { label: string; code: string }[] {
  let keys = KEYS.get(items);
  if (keys === undefined) {
    keys = items.map((item) => ({
      label: item.label.toLowerCase(),
      code: item.code.toLowerCase(),
    }));
    KEYS.set(items, keys);
  }
  return keys;
}

/**
 * Items whose label or code contains `query` (case-insensitive), in list order. An empty query
 * matches every item.
 */
export function matchPickerItems<T extends PickerItem>(
  items: readonly T[],
  query: string,
  options: { limit?: number } = {},
): PickerMatches<T> {
  const limit = options.limit ?? PICKER_LIMIT;
  const text = query.trim().toLowerCase();
  const keys = keysOf(items);
  const found: T[] = [];
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    if (text !== '') {
      const key = keys[i] as { label: string; code: string };
      if (!key.label.includes(text) && !key.code.includes(text)) {
        continue;
      }
    }
    total++;
    if (found.length < limit) {
      found.push(items[i] as T);
    }
  }
  return { items: found, total };
}
