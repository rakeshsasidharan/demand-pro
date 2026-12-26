import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import type { ImportObjectStore } from '../import_jobs/object_store';

/** A values file the pipeline reads by byte range: once whole in pass 1, then per scenario in pass 2. */
export interface ValuesFileSource {
  /** The file name the report names. */
  readonly name: string;
  readonly bytes: number;
  /** The raw bytes `[start, end)`. */
  openRange(start: number, end: number): Promise<Readable>;
}

/** A file in the imports bucket (S3 ranged reads in AWS, a directory locally). */
export function storeValuesSource(
  store: ImportObjectStore,
  key: string,
  name: string,
  bytes: number,
): ValuesFileSource {
  return { name, bytes, openRange: (start, end) => store.openRange(key, start, end) };
}

/** A file held in memory, for tests and small imports. */
export function textValuesSource(name: string, text: string | Buffer): ValuesFileSource {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  return {
    name,
    bytes: bytes.length,
    openRange: (start, end) => Promise.resolve(Readable.from([bytes.subarray(start, end)])),
  };
}

/** A file on local disk (the importer CLI and the benchmark). */
export function diskValuesSource(name: string, path: string, bytes: number): ValuesFileSource {
  return {
    name,
    bytes,
    openRange: (start, end) =>
      Promise.resolve(
        end <= start ? Readable.from([]) : createReadStream(path, { start, end: end - 1 }),
      ),
  };
}
