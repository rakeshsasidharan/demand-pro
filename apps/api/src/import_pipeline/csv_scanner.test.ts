import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { csvRow } from '../import/csv';
import { referenceScan, ValueLineScanner } from './csv_scanner';

const KEYS = 3;
const CELLS = 4;

function scanned(line: string, parseValues = true): ReturnType<typeof referenceScan> {
  const scanner = new ValueLineScanner(KEYS, CELLS);
  const ok = scanner.scan(line, parseValues);
  if (!ok) {
    return {
      error: scanner.error as string,
      fieldCount: 0,
      keys: [],
      badCell: -1,
      badText: '',
      cells: [],
    };
  }
  return {
    fieldCount: scanner.fieldCount,
    keys: scanner.keys.slice(0, Math.min(KEYS, scanner.fieldCount)),
    badCell: scanner.badCell,
    badText: scanner.badText,
    cells: Array.from(scanner.cells).slice(
      0,
      Math.max(0, Math.min(CELLS, scanner.fieldCount - KEYS)),
    ),
  };
}

/** Both scanners agree on a line, bit for bit (NaN equals NaN, and zero has no sign). */
function expectSame(line: string): void {
  const actual = scanned(line);
  const expected = referenceScan(line, KEYS, CELLS);
  expect({ ...actual, cells: [] }).toEqual({ ...expected, cells: [] });
  if (actual.error !== undefined || actual.badCell !== -1) {
    return;
  }
  const bits = (value: number): string =>
    Number.isNaN(value) ? 'nan' : Object.is(value, -0) ? '-0' : String(value);
  expect(actual.cells.map(bits)).toEqual(expected.cells.slice(0, actual.cells.length).map(bits));
}

describe('ValueLineScanner', () => {
  it('reads the keys and the decimal cells of a plain line', () => {
    const scanner = new ValueLineScanner(2, 4);
    expect(scanner.scan('BASE,UNITS,1,2.5,-3.25,0.000001', true)).toBe(true);
    expect(scanner.keys).toEqual(['BASE', 'UNITS']);
    expect(scanner.fieldCount).toBe(6);
    expect(Array.from(scanner.cells)).toEqual([1, 2.5, -3.25, 0.000001]);
    expect(scanner.badCell).toBe(-1);
  });

  it('treats empty and blank cells as no data', () => {
    const scanner = new ValueLineScanner(2, 3);
    scanner.scan('BASE,UNITS,,  ,7', true);
    expect(Array.from(scanner.cells).map((v) => (Number.isNaN(v) ? null : v))).toEqual([
      null,
      null,
      7,
    ]);
    expect(scanner.badCell).toBe(-1);
  });

  it('names the first cell that is not a decimal, with its trimmed text', () => {
    const scanner = new ValueLineScanner(2, 4);
    scanner.scan('BASE,UNITS,1, 1e3 ,x,1.1234567', false);
    expect(scanner.badCell).toBe(1);
    expect(scanner.badText).toBe('1e3');
  });

  it('rejects what the import rejects: too many digits, a bare sign, a trailing dot', () => {
    for (const cell of [
      '1234567890123',
      '-',
      '.5',
      '5.',
      '1.1234567',
      '+1',
      '1,5',
      '0x10',
      '1 2',
      '--1',
    ]) {
      const scanner = new ValueLineScanner(0, 1);
      scanner.scan(cell.includes(',') ? `"${cell}"` : cell, false);
      expect(scanner.badCell, cell).toBe(0);
    }
  });

  it('accepts the widest numeric(18,6) values exactly as Number() does', () => {
    for (const cell of [
      '999999999999.999999',
      '-999999999999.999999',
      '123456789012',
      '0.000001',
      '-0',
    ]) {
      const scanner = new ValueLineScanner(0, 1);
      scanner.scan(cell, true);
      expect(scanner.badCell, cell).toBe(-1);
      expect(scanner.cells[0], cell).toBe(Number(cell) === 0 ? 0 : Number(cell));
    }
  });

  it('keeps parseCsvLine for quoted lines, including its errors', () => {
    const scanner = new ValueLineScanner(2, 2);
    expect(scanner.scan('"BA,SE",UNITS,"1.5",2', true)).toBe(true);
    expect(scanner.keys).toEqual(['BA,SE', 'UNITS']);
    expect(Array.from(scanner.cells)).toEqual([1.5, 2]);
    expect(scanner.scan('"BASE,UNITS,1,2', true)).toBe(false);
    expect(scanner.error).toBe('unterminated quoted field');
    expect(scanner.scan('"BASE"x,UNITS,1,2', true)).toBe(false);
    expect(scanner.error).toBe('unexpected text after a quoted field');
  });

  it('counts the fields, including a trailing comma and extra fields', () => {
    const scanner = new ValueLineScanner(1, 2);
    scanner.scan('a,1,2,', false);
    expect(scanner.fieldCount).toBe(4);
    scanner.scan('a,1', false);
    expect(scanner.fieldCount).toBe(2);
  });
});

/** Fields from a small alphabet that hits every branch: digits, signs, dots, spaces, quotes. */
const piece = fc.constantFrom(
  '0',
  '1',
  '7',
  '9',
  '-',
  '.',
  ' ',
  '\t',
  'e',
  'x',
  '"',
  ',',
  '""',
  '00',
  '999',
  '123456',
  '1234567',
);
const noisy = fc.array(piece, { maxLength: 9 }).map((parts) => parts.join(''));
const decimal = fc
  .tuple(
    fc.boolean(),
    fc.integer({ min: 0, max: 999_999_999_999 }),
    fc.option(fc.integer({ min: 0, max: 999_999 }), { nil: undefined }),
    fc.integer({ min: 0, max: 2 }),
  )
  .map(([negative, whole, fraction, pad]) => {
    const text = `${negative ? '-' : ''}${whole}${
      fraction === undefined
        ? ''
        : `.${String(fraction)
            .padStart(1 + (fraction % 6), '0')
            .slice(0, 6)}`
    }`;
    return `${' '.repeat(pad)}${text}${' '.repeat(pad)}`;
  });
const cell = fc.oneof(
  { weight: 5, arbitrary: decimal },
  { weight: 1, arbitrary: fc.constant('') },
  { weight: 3, arbitrary: noisy },
);
const key = fc.oneof(fc.constantFrom('BASE', 'UNITS', 'P-1', ''), noisy);

describe('ValueLineScanner against parseCsvLine and the decimal regular expression', () => {
  it('agrees on lines built from quoted and unquoted fields (fuzz)', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(key, cell), { minLength: 0, maxLength: KEYS + CELLS + 2 }),
        fc.array(fc.boolean(), { minLength: KEYS + CELLS + 2, maxLength: KEYS + CELLS + 2 }),
        (fields, quote) => {
          // Quote some fields the way csvRow does, and some always, so both paths are exercised.
          const line = fields
            .map((field, index) =>
              quote[index] === true ? `"${field.replace(/"/g, '""')}"` : csvRow([field]),
            )
            .join(',');
          expectSame(line);
        },
      ),
      { numRuns: 20_000 },
    );
  });

  it('agrees on arbitrary text, with and without quotes (fuzz)', () => {
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 24 }).map((parts) => parts.join('')),
        (line) => {
          expectSame(line);
        },
      ),
      { numRuns: 20_000 },
    );
  });

  it('agrees on well formed decimals of every length, bit for bit (fuzz)', () => {
    fc.assert(
      fc.property(fc.array(decimal, { minLength: CELLS, maxLength: CELLS }), (cells) => {
        expectSame(['BASE', 'UNITS', 'P-1', ...cells].join(','));
      }),
      { numRuns: 20_000 },
    );
  });
});
