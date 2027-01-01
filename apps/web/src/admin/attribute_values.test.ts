import { describe, expect, it } from 'vitest';
import { valueRows, valuesCsv, valuesFileName } from './attribute_values';
import { SERVER_ITEMS } from './attribute_admin_test_support';
import { decodeMainItems } from './main_items';

const items = decodeMainItems(SERVER_ITEMS);
const family = items.attributes.find((attribute) => attribute.code === 'FAMILY')!;
const vendor = items.attributes.find((attribute) => attribute.code === 'VENDOR')!;

describe('valueRows', () => {
  it('lists the values in order with how many main items use each', () => {
    expect(valueRows(items, family).map((row) => [row.code, row.uses, row.blank])).toEqual([
      ['-', 0, true],
      ['TURIN', 2, false],
      ['GENOA', 1, false],
    ]);
    expect(valueRows(items, vendor).map((row) => [row.code, row.uses])).toEqual([
      ['-', 1],
      ['ALTOS-COMPUTING', 2],
      ['BETA-SYSTEMS', 0],
    ]);
  });
});

describe('valuesCsv', () => {
  it('writes code,description without the blank value, quoting where needed', () => {
    expect(valuesCsv(vendor)).toBe(
      'code,description\nALTOS-COMPUTING,Altos Computing\nBETA-SYSTEMS,Beta Systems\n',
    );
    const quoted = {
      ...family,
      values: [...family.values, { id: '9', code: 'A,B', description: 'Says "hi"', sortOrder: 9 }],
    };
    expect(valuesCsv(quoted)).toContain('"A,B","Says ""hi"""');
  });
});

describe('valuesFileName', () => {
  it('is lower case and safe for a download', () => {
    expect(valuesFileName('SERVER', 'FAMILY')).toBe('server_family_values.csv');
    expect(valuesFileName('My Dim', 'A/B')).toBe('my_dim_a_b_values.csv');
  });
});
