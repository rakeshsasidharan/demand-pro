import { describe, expect, it } from 'vitest';
import { PICKER_LIMIT, matchPickerItems, type PickerItem } from './picker_search';

const item = (id: string, label: string, code: string): PickerItem => ({ id, label, code });

const VALUES = [
  item('turin', 'Turin', 'TURIN'),
  item('altos', 'Altos Computing', 'ALTOS-COMPUTING'),
  item('genoa', 'Genoa', 'GENOA'),
  item('beta', 'Beta Systems', 'BETA-SYSTEMS'),
];

const ids = (items: readonly PickerItem[]) => items.map((value) => value.id);

describe('matchPickerItems', () => {
  it('matches the label or the code, ignoring case and surrounding spaces', () => {
    expect(ids(matchPickerItems(VALUES, ' syst ').items)).toEqual(['beta']);
    expect(ids(matchPickerItems(VALUES, 'altos-').items)).toEqual(['altos']);
    expect(ids(matchPickerItems(VALUES, 'n').items)).toEqual(['turin', 'altos', 'genoa']);
    expect(matchPickerItems(VALUES, 'nothing')).toEqual({ items: [], total: 0 });
  });

  it('matches every item for an empty query, in list order', () => {
    expect(matchPickerItems(VALUES, '')).toEqual({ items: VALUES, total: 4 });
  });

  it('returns the first matches up to the limit and counts the rest', () => {
    const many = Array.from({ length: 10_000 }, (_, i) => item(`m${i}`, `Item ${i}`, `M${i}`));
    const all = matchPickerItems(many, 'item');
    expect(all.items).toHaveLength(PICKER_LIMIT);
    expect(all.total).toBe(10_000);
    expect(all.items[0]?.id).toBe('m0');
    const few = matchPickerItems(many, 'item 99', { limit: 5 });
    expect(ids(few.items)).toEqual(['m99', 'm990', 'm991', 'm992', 'm993']);
    expect(few.total).toBe(111);
  });
});
