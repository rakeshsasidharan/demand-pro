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

  it('reads a byte range, half open, as raw bytes', async () => {
    await store.write('imports/a/r.csv', Readable.from(['héllo,world\n']), 100);
    const read = async (start: number, end: number): Promise<string> => {
      const chunks: Buffer[] = [];
      for await (const chunk of await store.openRange('imports/a/r.csv', start, end)) {
        chunks.push(chunk as Buffer);
      }
      return Buffer.concat(chunks).toString('utf8');
    };
    // "é" is two bytes, so "héllo," is seven bytes.
    expect(await read(0, 7)).toBe('héllo,');
    expect(await read(7, 12)).toBe('world');
    expect(await read(5, 5)).toBe('');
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
  it('asks S3 for the inclusive byte range of a half open range', async () => {
    const sent: unknown[] = [];
    const client = {
      send: (command: unknown) => {
        sent.push(command);
        return Promise.resolve({ Body: Readable.from([Buffer.from('abc')]) });
      },
    } as unknown as S3Client;
    const store = new S3ImportObjectStore('imports-bucket', client);
    const body = await store.openRange('imports/job/values.csv', 10, 20);
    const chunks: Buffer[] = [];
    for await (const chunk of body as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    expect(Buffer.concat(chunks).toString()).toBe('abc');
    expect((sent[0] as { input: { Range: string } }).input.Range).toBe('bytes=10-19');
    expect(sent).toHaveLength(1);
    await store.openRange('imports/job/values.csv', 5, 5);
    expect(sent).toHaveLength(1);
  });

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
