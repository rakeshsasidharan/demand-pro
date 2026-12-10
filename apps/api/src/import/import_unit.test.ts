import { describe, expect, it } from 'vitest';
import { csvField, csvRow, parseCsvLine } from './csv';
import { checkImportSize, LAMBDA_MAX_BYTES } from './import_service';
import { IssueLog } from './report';
import { readCsv, textSource, type CsvSource } from './source';
import { arrayElement, textArrayLiteral } from './staging';
import { exactHeader, parseInteger, tableRows } from './table';

async function collect<T>(rows: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const row of rows) {
    out.push(row);
  }
  return out;
}

describe('csv', () => {
  it('round-trips fields that need quoting', () => {
    const fields = ['plain', 'with,comma', 'with "quote"', '', 'é—'];
    expect(parseCsvLine(csvRow(fields))).toEqual(fields);
    expect(csvField(null)).toBe('');
    expect(csvField(12)).toBe('12');
  });

  it('keeps a trailing empty field and rejects bad quoting', () => {
    expect(parseCsvLine('a,b,')).toEqual(['a', 'b', '']);
    expect(parseCsvLine('"a",')).toEqual(['a', '']);
    expect(() => parseCsvLine('"open')).toThrow('unterminated quoted field');
    expect(() => parseCsvLine('"a"b')).toThrow('unexpected text after a quoted field');
  });
});

describe('readCsv', () => {
  it('numbers lines from 1, skips blank lines, drops a BOM and accepts CRLF', async () => {
    const lines = await collect(readCsv(textSource('f.csv', '﻿a,b\r\n\r\n1,2\r\n"x,y",3\n')));
    expect(lines.map((line) => [line.row, line.fields])).toEqual([
      [1, ['a', 'b']],
      [3, ['1', '2']],
      [4, ['x,y', '3']],
    ]);
  });

  it('reports bad quoting on the line instead of throwing', async () => {
    const lines = await collect(readCsv(textSource('f.csv', 'a\n"oops\n')));
    expect(lines[1]).toMatchObject({ row: 2, fields: [], error: 'unterminated quoted field' });
  });
});

describe('tableRows', () => {
  const header = exactHeader(['a', 'b']);
  const parse = (fields: string[]) => {
    const n = parseInteger(fields[1] ?? '', 0, 10);
    return n === undefined ? { error: 'b is not a number' } : { value: [fields[0], n] as const };
  };

  it('yields parsed rows and logs format problems with their row', async () => {
    const log = new IssueLog();
    const rows = await collect(
      tableRows(textSource('t.csv', 'a,b\nx,1\ny,zz\nz\nw,3\n'), header, () => 2, log, parse),
    );
    expect(rows).toEqual([
      { row: 2, value: ['x', 1] },
      { row: 5, value: ['w', 3] },
    ]);
    expect(log.issues).toEqual([
      { file: 't.csv', row: 3, reason: 'b is not a number' },
      { file: 't.csv', row: 4, reason: 'expected 2 fields, found 1' },
    ]);
  });

  it('stops at a wrong header and flags an empty file', async () => {
    const wrong = new IssueLog();
    expect(
      await collect(tableRows(textSource('t.csv', 'a,c\nx,1\n'), header, () => 2, wrong, parse)),
    ).toEqual([]);
    expect(wrong.issues).toEqual([{ file: 't.csv', row: 1, reason: 'expected the columns a, b' }]);
    const empty = new IssueLog();
    await collect(tableRows(textSource('e.csv', ''), header, () => 2, empty, parse));
    expect(empty.issues[0]).toMatchObject({ row: 0 });
    const badHeader = new IssueLog();
    await collect(tableRows(textSource('h.csv', '"a\n'), header, () => 2, badHeader, parse));
    expect(badHeader.issues[0]?.reason).toContain('bad header');
  });

  it('parseInteger accepts plain whole numbers within range only', () => {
    expect(parseInteger('7', 0, 9)).toBe(7);
    expect(parseInteger('-1', 0, 9)).toBeUndefined();
    expect(parseInteger('10', 0, 9)).toBeUndefined();
    expect(parseInteger('1.5', 0, 9)).toBeUndefined();
    expect(parseInteger('', 0, 9)).toBeUndefined();
    expect(parseInteger('1e3', 0, 9999)).toBeUndefined();
  });
});

describe('IssueLog', () => {
  it('lists up to the cap, counts the rest and sorts by file and row', () => {
    const log = new IssueLog(2);
    log.add({ file: 'b.csv', row: 9, reason: 'late' });
    log.add({ file: 'a.csv', row: 3, reason: 'one' });
    log.add({ file: 'a.csv', row: 1, reason: 'dropped from the list' });
    expect(log.total).toBe(3);
    expect(log.truncated).toBe(true);
    expect(log.remaining).toBe(0);
    expect(log.issues.map((issue) => `${issue.file}:${issue.row}`)).toEqual(['a.csv:3', 'b.csv:9']);
  });

  it('addCounted respects the cap but keeps the full total', () => {
    const log = new IssueLog(1);
    log.addCounted(5, [
      { file: 'f', row: 1, reason: 'x' },
      { file: 'f', row: 2, reason: 'y' },
    ]);
    expect(log.total).toBe(5);
    expect(log.issues).toHaveLength(1);
    expect(log.hasIssues).toBe(true);
  });
});

describe('staging literals', () => {
  it('quotes array elements so codes with commas, braces and quotes survive', () => {
    expect(arrayElement('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(textArrayLiteral(['A', 'B,C', '{x}'])).toBe('{"A","B,C","{x}"}');
  });
});

describe('checkImportSize', () => {
  const source = (bytes: number): CsvSource => ({
    name: 'f.csv',
    bytes,
    open: () => {
      throw new Error('unused');
    },
  });

  it('fits files up to the Lambda budget and estimates the duration', () => {
    expect(checkImportSize([source(10 * 1024 * 1024)])).toMatchObject({
      fits: true,
      estimatedSeconds: 10,
    });
    expect(checkImportSize([source(LAMBDA_MAX_BYTES)]).fits).toBe(true);
    expect(checkImportSize([source(LAMBDA_MAX_BYTES), source(1)]).fits).toBe(false);
  });
});
