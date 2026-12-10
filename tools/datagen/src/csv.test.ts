import { describe, expect, it } from 'vitest';
import { csvField, csvRow, parseCsvLine } from './csv';

describe('csvField and csvRow', () => {
  it('leaves plain text alone and writes null and undefined as empty', () => {
    expect(csvField('abc')).toBe('abc');
    expect(csvField(12.5)).toBe('12.5');
    expect(csvField(true)).toBe('true');
    expect(csvField(null)).toBe('');
    expect(csvField(undefined)).toBe('');
  });

  it('quotes fields with commas, quotes or line breaks and doubles inner quotes', () => {
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('a\nb')).toBe('"a\nb"');
  });

  it('joins fields with commas', () => {
    expect(csvRow(['a', 1, null, 'x,y'])).toBe('a,1,,"x,y"');
  });
});

describe('parseCsvLine', () => {
  it.each([
    ['a,b,c', ['a', 'b', 'c']],
    ['', ['']],
    ['a,,c', ['a', '', 'c']],
    ['a,', ['a', '']],
    [',', ['', '']],
    ['"a,b",c', ['a,b', 'c']],
    ['"say ""hi""",x', ['say "hi"', 'x']],
    ['x,"{""a"":1}"', ['x', '{"a":1}']],
    ['"a",', ['a', '']],
  ])('reads %j', (line, expected) => {
    expect(parseCsvLine(line)).toEqual(expected);
  });

  it('round-trips awkward fields', () => {
    const fields = ['plain', 'with,comma', 'with "quotes"', '', '{"k":"v,w"}', '—'];
    expect(parseCsvLine(csvRow(fields))).toEqual(fields);
  });

  it('rejects broken quoting', () => {
    expect(() => parseCsvLine('"open')).toThrow(/unterminated/);
    expect(() => parseCsvLine('"a"b,c')).toThrow(/unexpected text/);
  });
});
