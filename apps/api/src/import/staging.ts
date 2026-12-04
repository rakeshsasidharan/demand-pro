import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import copyStreams from 'pg-copy-streams';
import { csvRow } from './csv';
import { type ImportIssue, type IssueLog } from './report';

/** A row of columns for `COPY ... FROM STDIN (FORMAT csv)`; null or empty becomes NULL. */
export type StagedRow = ReadonlyArray<string | number | null>;

/**
 * Streams rows into a staging table with COPY, so a file of millions of rows never sits in
 * memory and never goes through a parameterised insert per row.
 */
export async function copyInto(
  client: pg.PoolClient,
  table: string,
  columns: readonly string[],
  rows: AsyncIterable<StagedRow>,
): Promise<void> {
  const target = client.query(
    copyStreams.from(`COPY ${table} (${columns.join(', ')}) FROM STDIN WITH (FORMAT csv)`),
  );
  async function* lines(): AsyncGenerator<string> {
    for await (const row of rows) {
      yield `${csvRow(row)}\n`;
    }
  }
  await pipeline(Readable.from(lines()), target);
}

/** Quotes one element of a Postgres array literal. */
export function arrayElement(value: string): string {
  const escaped = value.split('\\').join('\\\\').split('"').join('\\"');
  return `"${escaped}"`;
}

/** A `text[]` literal, for staging a row's member codes in one column. */
export function textArrayLiteral(values: readonly string[]): string {
  return `{${values.map(arrayElement).join(',')}}`;
}

interface CheckRow {
  readonly total: string;
  readonly row_no: number;
  readonly col: string | null;
  readonly reason: string;
}

/**
 * Runs one validation query and records what it finds. The query must return `total`
 * (a window count of all offending rows), `row_no`, `col` and `reason`, in row order, and
 * end with `LIMIT $LIMIT`, which is replaced by the next parameter.
 */
export async function runCheck(
  client: pg.PoolClient,
  log: IssueLog,
  file: string,
  sql: string,
  params: readonly unknown[] = [],
): Promise<void> {
  const limitIndex = params.length + 1;
  const result = await client.query<CheckRow>(sql.replace('$LIMIT', `$${limitIndex}`), [
    ...params,
    Math.max(log.remaining, 1),
  ]);
  const first = result.rows[0];
  if (first === undefined) {
    return;
  }
  const issues: ImportIssue[] = result.rows.map((row) => ({
    file,
    row: row.row_no,
    ...(row.col === null ? {} : { column: row.col }),
    reason: row.reason,
  }));
  log.addCounted(Number(first.total), issues);
}

/** Passes rows through while counting them. */
export async function* counting(
  rows: AsyncIterable<StagedRow>,
  counter: { rows: number },
): AsyncGenerator<StagedRow> {
  for await (const row of rows) {
    counter.rows += 1;
    yield row;
  }
}
