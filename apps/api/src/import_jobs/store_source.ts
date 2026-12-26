import { PassThrough } from 'node:stream';
import type { CsvSource } from '../import';
import type { ImportObjectStore } from './object_store';

/** A CSV source that reads an object from the store without loading it into memory. */
export function storeSource(
  store: ImportObjectStore,
  key: string,
  name: string,
  bytes: number,
): CsvSource {
  return {
    name,
    bytes,
    open: () => {
      const out = new PassThrough({ encoding: 'utf8' });
      store.open(key).then(
        (body) => {
          body.on('error', (error) => out.destroy(error));
          body.pipe(out);
        },
        (error: unknown) => out.destroy(error instanceof Error ? error : new Error(String(error))),
      );
      return out;
    },
  };
}
