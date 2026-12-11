import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalDiskObjectStore, UploadTooLargeError } from './object_store';
import { S3ImportObjectStore } from './s3_object_store';

describe('LocalDiskObjectStore', () => {
  let directory: string;
  let store: LocalDiskObjectStore;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'demandpro-imports-'));
    store = new LocalDiskObjectStore(directory, (key) => `/upload/${key}`);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('presigns the local endpoint', async () => {
    expect(await store.presignUpload('imports/a/b.csv')).toEqual({
      url: '/upload/imports/a/b.csv',
      expiresInSeconds: 900,
    });
  });

  it('writes, sizes and reads back a file', async () => {
    const written = await store.write('imports/a/b.csv', Readable.from(['x,y\n', '1,2\n']), 100);
    expect(written).toBe(8);
    expect(await store.size('imports/a/b.csv')).toBe(8);
    let text = '';
    for await (const chunk of await store.open('imports/a/b.csv')) {
      text += chunk;
    }
    expect(text).toBe('x,y\n1,2\n');
    expect(await readFile(join(directory, 'imports/a/b.csv'), 'utf8')).toBe(text);
  });

  it('reports a missing file as undefined', async () => {
    expect(await store.size('imports/none/x.csv')).toBeUndefined();
  });

  it('removes a partial file and refuses more than the announced size', async () => {
    await expect(
      store.write('imports/a/big.csv', Readable.from(['12345', '67890']), 6),
    ).rejects.toBeInstanceOf(UploadTooLargeError);
    expect(await store.size('imports/a/big.csv')).toBeUndefined();
  });

  it('never reaches outside its directory', async () => {
    await expect(store.size('../outside.csv')).rejects.toThrow(/outside the import directory/);
  });
});

describe('S3ImportObjectStore', () => {
  it('signs a 15 minute PUT for the exact length, locally', async () => {
    const client = new S3Client({
      region: 'us-west-2',
      credentials: { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' },
    });
    const store = new S3ImportObjectStore('imports-bucket', client);
    const upload = await store.presignUpload('imports/job/values.csv', 4096);
    const url = new URL(upload.url);
    expect(url.hostname).toBe('imports-bucket.s3.us-west-2.amazonaws.com');
    expect(url.pathname).toBe('/imports/job/values.csv');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
    expect(upload.expiresInSeconds).toBe(900);
  });
});
