import { type IssueLog } from './report';
import { readCsv, type CsvSource } from './source';

export interface TableRow<T> {
  readonly row: number;
  readonly value: T;
}

export type ParsedRow<T> = { readonly value: T } | { readonly error: string };

/** A parser turns the fields of one line into a value, or says why it cannot. */
export type RowParser<T> = (fields: string[]) => ParsedRow<T>;

/** Checks a header; returns a message when it is wrong. */
export type HeaderCheck = (columns: string[]) => string | undefined;

/**
 * Reads the data rows of a CSV file. The header is checked first. Format problems (a wrong
 * field count, bad quoting, a value that is not a number) are recorded in the log with their
 * row number and the row is dropped; the caller sees only parsed rows.
 */
export async function* tableRows<T>(
  source: CsvSource,
  checkHeader: HeaderCheck,
  fieldCount: (columns: string[]) => number,
  log: IssueLog,
  parse: RowParser<T>,
): AsyncGenerator<TableRow<T>> {
  let columns: string[] | undefined;
  let expected = 0;
  for await (const line of readCsv(source)) {
    if (columns === undefined) {
      if (line.error !== undefined) {
        log.add({ file: source.name, row: line.row, reason: `bad header: ${line.error}` });
        return;
      }
      const problem = checkHeader(line.fields);
      if (problem !== undefined) {
        log.add({ file: source.name, row: line.row, reason: problem });
        return;
      }
      columns = line.fields;
      expected = fieldCount(columns);
      continue;
    }
    if (line.error !== undefined) {
      log.add({ file: source.name, row: line.row, reason: line.error });
      continue;
    }
    if (line.fields.length !== expected) {
      log.add({
        file: source.name,
        row: line.row,
        reason: `expected ${expected} fields, found ${line.fields.length}`,
      });
      continue;
    }
    const parsed = parse(line.fields);
    if ('error' in parsed) {
      log.add({ file: source.name, row: line.row, reason: parsed.error });
      continue;
    }
    yield { row: line.row, value: parsed.value };
  }
  if (columns === undefined) {
    log.add({ file: source.name, row: 0, reason: 'the file is empty: a header row is required' });
  }
}
