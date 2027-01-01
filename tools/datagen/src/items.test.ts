import { describe, expect, it } from 'vitest';
import { parseCsvLine } from './csv';
import { FILES, HEADERS } from './formats';
import { buildItems, codeOf, writeItemFiles, buildAllItems, type TreeDimension } from './items';
import { MemorySink } from './sink';

const TREE: TreeDimension = {
  code: 'SERVER',
  name: 'Server',
  levels: ['Family', 'Vendor', 'Server Type'],
  members: [
    { code: 'F-1', name: 'Turin', parentCode: '', depth: 0 },
    { code: 'V-1', name: 'Altos Computing', parentCode: 'F-1', depth: 1 },
    {
      code: 'S-1',
      name: 'Altos R1',
      parentCode: 'V-1',
      depth: 2,
      attributes: { vendor: 'Altos Computing', cores: 64, ecc: true },
    },
    { code: 'S-2', name: 'Altos R2', parentCode: 'V-1', depth: 2, attributes: { cores: 32 } },
    { code: 'F-2', name: 'Genoa', parentCode: '', depth: 0 },
    { code: 'V-2', name: 'Altos-Computing', parentCode: 'F-2', depth: 1 },
    { code: 'S-3', name: 'Altos R3', parentCode: 'V-2', depth: 2 },
    { code: 'V-3', name: 'Altos Computing', parentCode: 'F-2', depth: 1 },
    { code: 'S-4', name: 'Altos R4', parentCode: 'V-3', depth: 2 },
  ],
};

describe('codeOf', () => {
  it('follows the code rule of tech spec §4.6', () => {
    expect(codeOf('Altos Computing')).toBe('ALTOS-COMPUTING');
    expect(codeOf('  AMD EPYC 9005 (Turin) ')).toBe('AMD-EPYC-9005-TURIN');
    expect(codeOf('memoryGb')).toBe('MEMORYGB');
    expect(codeOf('--a__b--')).toBe('A-B');
    expect(codeOf('···')).toBe('');
  });
});

describe('buildItems', () => {
  it('makes every leaf a main item named by the deepest level', () => {
    const items = buildItems(TREE);
    expect(items.mainItem).toBe('Server Type');
    expect(items.rows.map((row) => row[0])).toEqual(['S-1', 'S-2', 'S-3', 'S-4']);
    expect(items.rows.map((row) => row[1])).toEqual([
      'Altos R1',
      'Altos R2',
      'Altos R3',
      'Altos R4',
    ]);
  });

  it('makes each level above the deepest an attribute with the ancestors as values', () => {
    const items = buildItems(TREE);
    expect(items.header.slice(0, 4)).toEqual(['code', 'name', 'FAMILY', 'VENDOR']);
    expect(items.attributes.slice(0, 2)).toEqual([
      { code: 'FAMILY', name: 'Family', worksheetRow: true },
      { code: 'VENDOR', name: 'Vendor', worksheetRow: true },
    ]);
    expect(items.rows.map((row) => row[2])).toEqual(['TURIN', 'TURIN', 'GENOA', 'GENOA']);
  });

  it('gives members with the same name in one level one value, and tells clashing names apart', () => {
    const items = buildItems(TREE);
    // Altos Computing under Turin and under Genoa is one value; Altos-Computing has the same code
    // but another name, so it gets `-2`.
    expect(items.rows.map((row) => row[3])).toEqual([
      'ALTOS-COMPUTING',
      'ALTOS-COMPUTING',
      'ALTOS-COMPUTING-2',
      'ALTOS-COMPUTING',
    ]);
  });

  it('adds the free-form attributes of the leaves, with blank cells, and skips a repeated level', () => {
    const items = buildItems(TREE);
    // `vendor` would repeat the VENDOR attribute.
    expect(items.header).toEqual(['code', 'name', 'FAMILY', 'VENDOR', 'CORES', 'ECC']);
    expect(items.attributes.slice(2)).toEqual([
      { code: 'CORES', name: 'cores', worksheetRow: false },
      { code: 'ECC', name: 'ecc', worksheetRow: false },
    ]);
    expect(items.rows.map((row) => row.slice(4))).toEqual([
      ['64', 'true'],
      ['32', ''],
      ['', ''],
      ['', ''],
    ]);
  });

  it('is a single column of names for a one level dimension', () => {
    const items = buildItems({
      code: 'FLAT',
      name: 'Flat',
      levels: ['Thing'],
      members: [{ code: 'T-1', name: 'One', parentCode: '', depth: 0 }],
    });
    expect(items.header).toEqual(['code', 'name']);
    expect(items.mainItem).toBe('Thing');
    expect(items.rows).toEqual([['T-1', 'One']]);
  });

  it('refuses levels that cannot be attribute codes', () => {
    const levels = (names: string[]): TreeDimension => ({
      code: 'D',
      name: 'D',
      levels: names,
      members: [],
    });
    expect(() => buildItems(levels(['Code', 'Item']))).toThrow(/cannot be an attribute code/);
    expect(() => buildItems(levels(['···', 'Item']))).toThrow(/cannot be an attribute code/);
    expect(() => buildItems(levels(['A b', 'A-b', 'Item']))).toThrow(/same attribute code/);
  });
});

describe('writeItemFiles', () => {
  it('writes attributes.csv and one main items file per dimension', async () => {
    const sink = new MemorySink();
    const files = await writeItemFiles(sink, buildAllItems([TREE]));
    expect(files.map((file) => file.name)).toEqual([
      FILES.attributes,
      FILES.attributeValues,
      FILES.items('SERVER'),
    ]);
    const lines = (file: string): string[][] =>
      sink
        .text(file)
        .split('\n')
        .filter(Boolean)
        .map((line) => parseCsvLine(line));
    expect(lines(FILES.attributes)).toEqual([
      [...HEADERS.attributes],
      ['SERVER', 'FAMILY', 'Family', 'true'],
      ['SERVER', 'VENDOR', 'Vendor', 'true'],
      ['SERVER', 'CORES', 'cores', 'false'],
      ['SERVER', 'ECC', 'ecc', 'false'],
    ]);
    expect(lines(FILES.items('SERVER'))[1]).toEqual([
      'S-1',
      'Altos R1',
      'TURIN',
      'ALTOS-COMPUTING',
      '64',
      'true',
    ]);
    expect(lines(FILES.attributeValues)).toEqual([
      [...HEADERS.attributeValues],
      ['SERVER', 'FAMILY', 'TURIN', 'Turin'],
      ['SERVER', 'FAMILY', 'GENOA', 'Genoa'],
      ['SERVER', 'VENDOR', 'ALTOS-COMPUTING', 'Altos Computing'],
      ['SERVER', 'VENDOR', 'ALTOS-COMPUTING-2', 'Altos-Computing'],
      ['SERVER', 'CORES', '64', '64'],
      ['SERVER', 'CORES', '32', '32'],
      ['SERVER', 'ECC', 'true', 'true'],
    ]);
    expect(files[2]?.rows).toBe(4);
  });
});
