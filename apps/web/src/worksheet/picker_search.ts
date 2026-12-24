import type { PickerMember } from './runtime';

/** Picker rows rendered at most; the rest are counted, so large dimensions stay fast. */
export const PICKER_LIMIT = 100;

export interface PickerMatches {
  /** The first matches in tree order, at most the limit. */
  readonly members: readonly PickerMember[];
  /** Every match, rendered or not. */
  readonly total: number;
}

/** Lower-cased name and code per member, built once per list. */
const KEYS = new WeakMap<readonly PickerMember[], { name: string; code: string }[]>();

function keysOf(members: readonly PickerMember[]): { name: string; code: string }[] {
  let keys = KEYS.get(members);
  if (keys === undefined) {
    keys = members.map((member) => ({
      name: member.name.toLowerCase(),
      code: member.code.toLowerCase(),
    }));
    KEYS.set(members, keys);
  }
  return keys;
}

/**
 * Members whose name or code contains `query` (case-insensitive), optionally only those for
 * which `include` is true. An empty query matches every member.
 */
export function matchPickerMembers(
  members: readonly PickerMember[],
  query: string,
  options: { limit?: number; include?: (member: PickerMember) => boolean } = {},
): PickerMatches {
  const limit = options.limit ?? PICKER_LIMIT;
  const text = query.trim().toLowerCase();
  const keys = keysOf(members);
  const found: PickerMember[] = [];
  let total = 0;
  for (let i = 0; i < members.length; i++) {
    const member = members[i] as PickerMember;
    if (options.include !== undefined && !options.include(member)) {
      continue;
    }
    if (text !== '') {
      const key = keys[i] as { name: string; code: string };
      if (!key.name.includes(text) && !key.code.includes(text)) {
        continue;
      }
    }
    total++;
    if (found.length < limit) {
      found.push(member);
    }
  }
  return { members: found, total };
}
