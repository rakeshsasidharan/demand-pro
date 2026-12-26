import { describe, expect, it } from 'vitest';
import { formatTsv, parseTsv } from './clipboard';

describe('formatTsv', () => {
  it('joins cells with tabs and rows with line feeds, with no trailing line feed', () => {
    expect(
      formatTsv([
        ['1', '', '3.5'],
        ['', '', ''],
      ]),
    ).toBe('1\t\t3.5\n\t\t');
  });

  it('writes nothing for no rows', () => {
    expect(formatTsv([])).toBe('');
  });
});

describe('parseTsv', () => {
  it('reads rows and cells, keeping empty cells', () => {
    expect(parseTsv('1\t\t3\n\t5\t')).toEqual([
      ['1', '', '3'],
      ['', '5', ''],
    ]);
  });

  it('accepts Windows line endings and drops the one empty line spreadsheets add at the end', () => {
    expect(parseTsv('1\t2\r\n3\t4\r\n')).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(parseTsv('1\n2\n')).toEqual([['1'], ['2']]);
  });

  it('keeps an empty line in the middle as a row with one empty cell', () => {
    expect(parseTsv('1\n\n2')).toEqual([['1'], [''], ['2']]);
  });

  it('reads quoted cells as spreadsheets write them', () => {
    expect(parseTsv('"1"\t"a\tb"\n"x ""y"" z"\t"line\nbreak"')).toEqual([
      ['1', 'a\tb'],
      ['x "y" z', 'line\nbreak'],
    ]);
  });

  it('has no rows for empty text', () => {
    expect(parseTsv('')).toEqual([]);
  });

  it('round-trips what it writes', () => {
    const rows = [
      ['1', '', '-2.5'],
      ['', '7', ''],
    ];
    expect(parseTsv(formatTsv(rows))).toEqual(rows);
  });
});
