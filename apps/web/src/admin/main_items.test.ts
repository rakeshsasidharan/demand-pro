import { buildDimensionIndex } from '@demandpro/hierarchy';
import { describe, expect, it } from 'vitest';
import { SERVER_ITEMS } from './attribute_admin_test_support';
import {
  VALUE_PICKER_LIMIT,
  allMemberId,
  attributesByName,
  decodeMainItems,
  mainItemsAsMembers,
  mainItemsSampleCsv,
  matchValues,
  searchMainItems,
} from './main_items';

describe('decodeMainItems', () => {
  it('decodes each item’s value per attribute from the base64 value positions', () => {
    const decoded = decodeMainItems(SERVER_ITEMS);
    expect(decoded.mainItem).toEqual({ attributeId: '10', name: 'Server Type' });
    expect(decoded.items.map((item) => [item.code, item.values])).toEqual([
      ['TURIN-1S-64C', { '11': '111', '12': '121' }],
      ['GENOA-2S-96C', { '11': '112', '12': '121' }],
      ['TURIN-2S-128C', { '11': '111', '12': '120' }],
    ]);
    const family = decoded.attributes.find((attribute) => attribute.id === '11');
    expect(family?.blankId).toBe('110');
    expect(family?.values.map((value) => value.description)).toEqual(['-', 'Turin', 'Genoa']);
    expect(family?.byId.get('112')?.code).toBe('GENOA');
  });

  it('sorts items and values by their sort order', () => {
    const decoded = decodeMainItems({
      ...SERVER_ITEMS,
      sortOrder: [3, 1, 2],
      attributes: [
        {
          ...(SERVER_ITEMS.attributes[0] as (typeof SERVER_ITEMS.attributes)[number]),
          values: {
            ids: ['110', '111', '112'],
            codes: ['-', 'TURIN', 'GENOA'],
            descriptions: ['-', 'Turin', 'Genoa'],
            sortOrder: [0, 2, 1],
          },
        },
      ],
    });
    expect(decoded.items.map((item) => item.code)).toEqual([
      'GENOA-2S-96C',
      'TURIN-2S-128C',
      'TURIN-1S-64C',
    ]);
    expect(decoded.attributes[0]?.values.map((value) => value.code)).toEqual([
      '-',
      'GENOA',
      'TURIN',
    ]);
  });

  it('reads a dimension without main items', () => {
    const decoded = decodeMainItems({
      ...SERVER_ITEMS,
      ids: [],
      codes: [],
      names: [],
      sortOrder: [],
      attributes: SERVER_ITEMS.attributes.map((attribute) => ({ ...attribute, valueIndex: '' })),
    });
    expect(decoded.items).toEqual([]);
    expect(decoded.attributes).toHaveLength(2);
  });
});

describe('attributesByName and searchMainItems', () => {
  it('lists attributes by name, since they have no order (D27)', () => {
    expect(attributesByName(decodeMainItems(SERVER_ITEMS).attributes).map((a) => a.name)).toEqual([
      'Family',
      'Vendor',
    ]);
  });

  it('finds main items by code or name, ignoring case', () => {
    const { items } = decodeMainItems(SERVER_ITEMS);
    expect(searchMainItems(items, '').map((item) => item.code)).toHaveLength(3);
    expect(searchMainItems(items, 'genoa').map((item) => item.code)).toEqual(['GENOA-2S-96C']);
    expect(searchMainItems(items, '128c').map((item) => item.code)).toEqual(['TURIN-2S-128C']);
    expect(searchMainItems(items, 'nothing')).toEqual([]);
  });
});

describe('matchValues', () => {
  const values = Array.from({ length: 150 }, (_value, at) => ({
    id: String(at),
    code: `V${at}`,
    description: at === 7 ? 'Altos Computing' : `Value ${at}`,
    sortOrder: at,
  }));

  it('lists the first matches and counts them all', () => {
    const all = matchValues(values, '');
    expect(all.values).toHaveLength(VALUE_PICKER_LIMIT);
    expect(all.total).toBe(150);
  });

  it('matches the description or the code', () => {
    expect(matchValues(values, 'altos').values.map((value) => value.id)).toEqual(['7']);
    expect(matchValues(values, 'v149').values.map((value) => value.id)).toEqual(['149']);
  });
});

describe('mainItemsSampleCsv', () => {
  it('writes code, name and one column per attribute code, blank for the blank value', () => {
    expect(mainItemsSampleCsv(decodeMainItems(SERVER_ITEMS), 3)).toBe(
      [
        'code,name,FAMILY,VENDOR',
        'TURIN-1S-64C,Turin 1S 64-core,TURIN,ALTOS-COMPUTING',
        'GENOA-2S-96C,Genoa 2S 96-core,GENOA,ALTOS-COMPUTING',
        'TURIN-2S-128C,Turin 2S 128-core,TURIN,',
        '',
      ].join('\n'),
    );
  });

  it('writes an example row for a dimension with no main items, and quotes commas', () => {
    const decoded = decodeMainItems({
      ...SERVER_ITEMS,
      ids: ['1'],
      codes: ['A'],
      names: ['Big, fast'],
      sortOrder: [0],
      attributes: [],
    });
    expect(mainItemsSampleCsv(decoded)).toBe('code,name\nA,"Big, fast"\n');
    expect(mainItemsSampleCsv({ ...decoded, items: [] })).toBe('code,name\nITEM-1,First item\n');
  });
});

describe('mainItemsAsMembers', () => {
  it('puts the main items under one All member, at positions in ids order', () => {
    const members = mainItemsAsMembers(SERVER_ITEMS);
    expect(members.ids[0]).toBe(allMemberId('1'));
    const index = buildDimensionIndex(members);
    expect(Array.from(index.leafMembers, (member) => members.ids[member])).toEqual([
      '101',
      '102',
      '103',
    ]);
  });
});
