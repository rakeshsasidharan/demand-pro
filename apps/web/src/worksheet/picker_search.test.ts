import { describe, expect, it } from 'vitest';
import { PICKER_LIMIT, matchPickerMembers } from './picker_search';
import type { PickerMember } from './runtime';

const member = (id: string, name: string, code: string, depth = 0): PickerMember => ({
  id,
  name,
  code,
  depth,
  path: '',
});

const MEMBERS = [
  member('east', 'East', 'R-EAST'),
  member('x', 'Site X', 'S-001', 1),
  member('west', 'West', 'R-WEST'),
  member('z', 'Site Z', 'S-002', 1),
];

const ids = (members: readonly PickerMember[]) => members.map((m) => m.id);

describe('matchPickerMembers', () => {
  it('matches the name or the code, ignoring case and surrounding spaces', () => {
    expect(ids(matchPickerMembers(MEMBERS, ' site ').members)).toEqual(['x', 'z']);
    expect(ids(matchPickerMembers(MEMBERS, 's-002').members)).toEqual(['z']);
    expect(ids(matchPickerMembers(MEMBERS, 'r-').members)).toEqual(['east', 'west']);
    expect(matchPickerMembers(MEMBERS, 'nothing')).toEqual({ members: [], total: 0 });
  });

  it('matches every member for an empty query, in tree order', () => {
    expect(matchPickerMembers(MEMBERS, '')).toEqual({ members: MEMBERS, total: 4 });
  });

  it('keeps only included members', () => {
    const result = matchPickerMembers(MEMBERS, '', { include: (m) => m.depth === 1 });
    expect(ids(result.members)).toEqual(['x', 'z']);
    expect(result.total).toBe(2);
  });

  it('returns the first matches up to the limit and counts the rest', () => {
    const many = Array.from({ length: 10_000 }, (_, i) => member(`m${i}`, `Member ${i}`, `M${i}`));
    const all = matchPickerMembers(many, 'member');
    expect(all.members).toHaveLength(PICKER_LIMIT);
    expect(all.total).toBe(10_000);
    expect(all.members[0]?.id).toBe('m0');
    const few = matchPickerMembers(many, 'member 99', { limit: 5 });
    expect(ids(few.members)).toEqual(['m99', 'm990', 'm991', 'm992', 'm993']);
    expect(few.total).toBe(111);
  });
});
