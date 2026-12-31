import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeDelta } from '../cube/cell_delta';
import {
  assertSupportedFormat,
  CURRENT_FORMAT,
  DELTA_SUMMARY_FORMAT,
  ENTRY_FORMAT_POLICY,
  decodeModelDocument,
  encodeModelDocument,
  openBody,
  sealBody,
  supportedFormats,
  UnsupportedFormatError,
  WRITE_FORMAT,
  type FormatPolicy,
} from './stored_format';

const here = fileURLToPath(new URL('.', import.meta.url));

function fixture(format: number, name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(here, '__fixtures__', `format_${String(format)}`, name)));
}

/** Release N+1 while it still writes format N: reads N and N+1. */
const READS_BOTH: FormatPolicy = { current: 2, previous: 1 };

describe('format policy', () => {
  it('accepts the current format and the one before it, nothing else', () => {
    expect(supportedFormats({ current: 1 })).toEqual([1]);
    expect(supportedFormats(READS_BOTH)).toEqual([1, 2]);
    expect(WRITE_FORMAT).toBeLessThanOrEqual(CURRENT_FORMAT);
    for (const format of [0, 3, -1, 1.5, Number.NaN, '1', undefined, null]) {
      expect(() => assertSupportedFormat('x', format, READS_BOTH)).toThrow(UnsupportedFormatError);
    }
  });

  it('names the object, the format found and the supported ones in the error', () => {
    const error = (() => {
      try {
        assertSupportedFormat('base b1', 7, READS_BOTH);
      } catch (caught) {
        return caught as UnsupportedFormatError;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(UnsupportedFormatError);
    expect(error?.found).toBe(7);
    expect(error?.supported).toEqual([1, 2]);
    expect(error?.message).toBe(
      'base b1 is in format 7, which this release cannot read; it reads format 1, 2',
    );
  });
});

describe('binary objects', () => {
  it('seals and opens a body, whatever it holds', () => {
    for (const body of [
      new Uint8Array(),
      new Uint8Array([0, 255, 68, 80]),
      new Uint8Array(70_000).fill(9),
    ]) {
      const sealed = sealBody(body);
      expect(sealed.byteLength).toBe(body.byteLength + 5);
      expect(openBody('x', sealed)).toEqual({ format: WRITE_FORMAT, body });
    }
  });

  it('opens a body that is a view into a larger buffer', () => {
    const sealed = sealBody(new Uint8Array([1, 2, 3]));
    const larger = new Uint8Array(sealed.byteLength + 8);
    larger.set(sealed, 5);
    expect(openBody('x', larger.subarray(5, 5 + sealed.byteLength)).body).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });

  it('refuses an unknown format, naming it and the supported ones', () => {
    const future = sealBody(new Uint8Array([1]), 9);
    expect(() => openBody('delta payload of s1 version 4', future)).toThrow(
      'delta payload of s1 version 4 is in format 9, which this release cannot read; it reads format 1',
    );
    expect(() => openBody('x', sealBody(new Uint8Array(), 1), { current: 2 })).toThrow(
      UnsupportedFormatError,
    );
  });

  it('refuses an object that has no header', () => {
    for (const stored of [
      new Uint8Array(),
      new Uint8Array([1]),
      new Uint8Array(20),
      Buffer.from('{"cells":[]}'),
    ]) {
      expect(() => openBody('base', stored)).toThrow(/no readable format number/);
    }
  });

  it('refuses formats a header cannot hold', () => {
    for (const format of [0, 256, 1.5, -1]) {
      expect(() => sealBody(new Uint8Array(), format)).toThrow(RangeError);
    }
  });

  it('release N reads what release N-1 wrote, and release N-1 refuses what N writes', () => {
    const writtenByPrevious = sealBody(new Uint8Array([4]), 1);
    const writtenByNext = sealBody(new Uint8Array([4]), 2);
    expect(openBody('x', writtenByPrevious, READS_BOTH).format).toBe(1);
    expect(openBody('x', writtenByNext, READS_BOTH).format).toBe(2);
    expect(() => openBody('x', writtenByNext, { current: 1 })).toThrow(UnsupportedFormatError);
  });
});

describe('model documents', () => {
  it('round-trips a document with its format number first', async () => {
    const stored = await encodeModelDocument({ modelVersion: 3, nextId: 10, dimensions: [] });
    expect(await decodeModelDocument('model m', stored)).toEqual({
      format: WRITE_FORMAT,
      modelVersion: 3,
      nextId: 10,
      dimensions: [],
    });
  });

  it('refuses a document that sets its own format', async () => {
    await expect(encodeModelDocument({ format: 1 })).rejects.toThrow(RangeError);
  });

  it('refuses an unknown or missing format, and bytes that are not a document', async () => {
    const future = await encodeModelDocument({ modelVersion: 1 }, 9);
    await expect(decodeModelDocument('model m', future)).rejects.toThrow(
      'model m is in format 9, which this release cannot read; it reads format 1',
    );
    for (const stored of [
      gzipSync('{"modelVersion":1}'),
      gzipSync('[1]'),
      gzipSync('null'),
      gzipSync('not json'),
      new Uint8Array([1, 2, 3]),
    ]) {
      await expect(decodeModelDocument('model m', stored)).rejects.toThrow(UnsupportedFormatError);
    }
  });

  it('release N reads documents of N-1', async () => {
    const old = await encodeModelDocument({ modelVersion: 1 }, 1);
    expect((await decodeModelDocument('m', old, READS_BOTH)).format).toBe(1);
    const next = await encodeModelDocument({ modelVersion: 1 }, 2);
    await expect(decodeModelDocument('m', next, { current: 1 })).rejects.toThrow(
      UnsupportedFormatError,
    );
  });
});

describe('golden files: every accepted format is still readable', () => {
  it('format 1 delta payload', () => {
    const { format, body } = openBody('golden', fixture(1, 'delta_payload.bin'));
    expect(format).toBe(1);
    expect(JSON.parse(Buffer.from(body).toString('utf8'))).toEqual([
      { cell: 'a', expect: 0, set: 5 },
    ]);
  });

  it('format 1 base', () => {
    const { format, body } = openBody('golden', fixture(1, 'base.bin'));
    expect(format).toBe(1);
    expect(JSON.parse(Buffer.from(body).toString('utf8'))).toEqual({
      cells: [['a', 5]],
      epochs: [],
    });
  });

  it('format 1 model document', async () => {
    expect(await decodeModelDocument('golden', fixture(1, 'model_document.json.gz'))).toEqual({
      format: 1,
      modelVersion: 3,
      nextId: 10,
      dimensions: [],
    });
  });

  it('this release still writes bytes identical to the format 1 binary golden files', () => {
    const delta = Buffer.from(JSON.stringify([{ cell: 'a', expect: 0, set: 5 }]));
    expect(
      Buffer.from(sealBody(delta, 1)).equals(Buffer.from(fixture(1, 'delta_payload.bin'))),
    ).toBe(true);
  });

  it('format 2 delta with change summaries (#231)', () => {
    const { format, body } = openBody(
      'golden',
      fixture(DELTA_SUMMARY_FORMAT, 'delta_summary.bin'),
      ENTRY_FORMAT_POLICY,
    );
    expect(format).toBe(2);
    const delta = decodeDelta(body);
    expect(delta.audit[0]?.scope).toEqual({
      path: [{ attributeId: '7', valueId: '8' }],
      periodId: '9',
    });
    expect(delta.cubes[0]?.cells).toEqual([{ measureId: '2', row: 0, week: 1, value: 5 }]);
    expect(delta.summaries).toEqual([new Uint8Array([1, 2, 3])]);
    // Readers of entry bodies accept both formats.
    expect(supportedFormats(ENTRY_FORMAT_POLICY)).toEqual([1, 2]);
  });

  it('has a golden directory for every format the reader accepts', () => {
    for (const format of [...supportedFormats(), ...supportedFormats(ENTRY_FORMAT_POLICY)]) {
      expect(statSync(join(here, '__fixtures__', `format_${String(format)}`)).isDirectory()).toBe(
        true,
      );
    }
  });
});

describe('only two stores delete objects', () => {
  function sources(directory: string): string[] {
    return readdirSync(directory).flatMap((name) => {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) {
        return name === 'node_modules' ? [] : sources(path);
      }
      return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
    });
  }

  it('imports a DeleteObject command nowhere in the API sources but the two stores that clean up their own bucket', () => {
    const offenders = sources(join(here, '..'))
      .filter((path) => /DeleteObjects?(Command|Input)\b/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(join(here, '..'), path));
    // The garbage collector's store (design §7.2, the data bucket) and the DR bucket's store (§7.4,
    // pruning the bundles it wrote). The roles with s3:DeleteObject are checked in the infra tests.
    expect(offenders.sort()).toEqual(['event_log/s3_dr_bucket.ts', 'event_log/s3_gc_store.ts']);
  });
});
