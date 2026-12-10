import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { parseCsvLine } from './csv';

/** A CSV file to import: a name for reports, a size for the pre-check, and a way to read it. */
export interface CsvSource {
  readonly name: string;
  readonly bytes: number;
  open(): Readable;
}

export function textSource(name: string, text: string): CsvSource {
  return {
    name,
    bytes: Buffer.byteLength(text),
    open: () => Readable.from([text]),
  };
}

export async function fileSource(path: string): Promise<CsvSource> {
  const info = await stat(path);
  return {
    name: basename(path),
    bytes: info.size,
    open: () => createReadStream(path, { encoding: 'utf8' }),
  };
}

export interface CsvLine {
  /** 1-based line number in the file; the header is line 1. */
  readonly row: number;
  readonly fields: string[];
  /** Set when the line could not be split (bad quoting); `fields` is then empty. */
  readonly error?: string;
}

/**
 * Reads a source line by line, without loading it into memory. Blank lines are skipped (their
 * numbers are still counted), a UTF-8 byte order mark is dropped, and CRLF is accepted.
 */
export async function* readCsv(source: CsvSource): AsyncGenerator<CsvLine> {
  const lines = createInterface({ input: source.open(), crlfDelay: Infinity });
  let row = 0;
  try {
    for await (const raw of lines) {
      row += 1;
      const line = row === 1 && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      if (line.trim() === '') {
        continue;
      }
      try {
        yield { row, fields: parseCsvLine(line) };
      } catch (error) {
        yield { row, fields: [], error: error instanceof Error ? error.message : String(error) };
      }
    }
  } finally {
    lines.close();
  }
}
