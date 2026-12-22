import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalDiskSnapshotStore } from '../snapshot/snapshot_store';
import { baseBlobKey, blobStoreOver, deltaBlobKey, type BlobStore } from './log_store';
import { MemoryBlobStore } from './memory_stores';
import { modelBlobKey, S3BlobStore, type S3BlobClient } from './s3_blob_store';
import { startTestS3, type TestS3 } from './test_s3';

let s3: TestS3;
let counter = 0;

beforeAll(async () => {
  s3 = await startTestS3();
});

afterAll(async () => {
  await s3.stop();
});

/** A key no other test uses, so the tests can share one bucket. */
function fresh(name: string): string {
  counter += 1;
  return `deltas/run-${String(Date.now())}-${String(counter)}/${name}.bin`;
}

const subjects: {
  name: string;
  create: () => Promise<{ blobs: BlobStore; done(): Promise<void> }>;
}[] = [
  {
    name: 'memory',
    create: () => Promise.resolve({ blobs: new MemoryBlobStore(), done: () => Promise.resolve() }),
  },
  {
    name: 'local disk',
    create: async () => {
      const root = await mkdtemp(join(tmpdir(), 'demandpro-blobs-'));
      return {
        blobs: blobStoreOver(new LocalDiskSnapshotStore(root)),
        done: () => rm(root, { recursive: true, force: true }),
      };
    },
  },
  {
    name: 'S3 (local S3-compatible server)',
    create: () =>
      Promise.resolve({
        blobs: new S3BlobStore(s3.bucket, s3.client),
        done: () => Promise.resolve(),
      }),
  },
];

describe.each(subjects)('BlobStore contract: $name', ({ create }) => {
  it('returns undefined for a missing key', async () => {
    const { blobs, done } = await create();
    try {
      expect(await blobs.get(fresh('missing'))).toBeUndefined();
    } finally {
      await done();
    }
  });

  it('writes a key once and never replaces it', async () => {
    const { blobs, done } = await create();
    try {
      const key = fresh('once');
      expect(await blobs.putIfAbsent(key, new Uint8Array([1, 2]))).toBe(true);
      expect(await blobs.putIfAbsent(key, new Uint8Array([9]))).toBe(false);
      expect(await blobs.get(key)).toEqual(new Uint8Array([1, 2]));
    } finally {
      await done();
    }
  });

  it('keeps every byte of a binary body, empty ones included', async () => {
    const { blobs, done } = await create();
    try {
      const body = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7) % 256);
      const big = fresh('big');
      const empty = fresh('empty');
      expect(await blobs.putIfAbsent(big, body)).toBe(true);
      expect(await blobs.putIfAbsent(empty, new Uint8Array())).toBe(true);
      expect(Buffer.from((await blobs.get(big)) ?? []).equals(Buffer.from(body))).toBe(true);
      expect(await blobs.get(empty)).toEqual(new Uint8Array());
    } finally {
      await done();
    }
  });

  it('lets exactly one of several concurrent writers of a key win', async () => {
    const { blobs, done } = await create();
    try {
      const key = fresh('race');
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => blobs.putIfAbsent(key, new Uint8Array([i]))),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await blobs.get(key)).toEqual(new Uint8Array([results.indexOf(true)]));
    } finally {
      await done();
    }
  });
});

describe('S3BlobStore', () => {
  it('writes with If-None-Match and uses only GET and PUT', async () => {
    const store = new S3BlobStore(s3.bucket, s3.client);
    const key = fresh('methods');
    const before = s3.requests.length;
    await store.putIfAbsent(key, new Uint8Array([1]));
    await store.putIfAbsent(key, new Uint8Array([2]));
    await store.get(key);
    expect(s3.requests.slice(before)).toEqual([`PUT /${key}`, `PUT /${key}`, `GET /${key}`]);
  });

  it('sends the conditional header and names the bucket', async () => {
    const sent: unknown[] = [];
    const client: S3BlobClient = {
      send: (command) => {
        sent.push((command as { input: unknown }).input);
        return Promise.resolve({});
      },
    };
    await new S3BlobStore('bucket-a', client).putIfAbsent('models/x.json.gz', new Uint8Array([1]));
    expect(sent).toEqual([
      expect.objectContaining({ Bucket: 'bucket-a', Key: 'models/x.json.gz', IfNoneMatch: '*' }),
    ]);
  });

  it.each([
    ['PreconditionFailed', 412],
    ['ConditionalRequestConflict', 409],
  ])('counts %s as a key taken by an earlier try', async (name, status) => {
    const client: S3BlobClient = {
      send: () =>
        Promise.reject(
          Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } }),
        ),
    };
    expect(await new S3BlobStore('b', client).putIfAbsent('a/b', new Uint8Array())).toBe(false);
  });

  it('rethrows every other failure, on read and on write', async () => {
    const client: S3BlobClient = {
      send: () =>
        Promise.reject(
          Object.assign(new Error('boom'), {
            name: 'InternalError',
            $metadata: { httpStatusCode: 500 },
          }),
        ),
    };
    const store = new S3BlobStore('b', client);
    await expect(store.get('a/b')).rejects.toThrow('boom');
    await expect(store.putIfAbsent('a/b', new Uint8Array())).rejects.toThrow('boom');
  });

  it('refuses keys that could leave the layout', async () => {
    const store = new S3BlobStore(s3.bucket, s3.client);
    for (const key of ['', '/x', 'a//b', 'a/../b', 'a b', '../x']) {
      await expect(store.get(key)).rejects.toThrow(RangeError);
      await expect(store.putIfAbsent(key, new Uint8Array())).rejects.toThrow(RangeError);
    }
  });
});

describe('keys follow design §2', () => {
  it('builds delta, base and model keys', () => {
    const writeId = '0b0f6f2c-6a34-4c0e-9d57-2c1a7d0d4a11';
    expect(deltaBlobKey('s1', 7, writeId)).toBe(`deltas/s1/000000000007-${writeId}.bin`);
    expect(baseBlobKey('s1', 2, 7, writeId)).toBe(
      `bases/s1/000000000002-000000000007-${writeId}.bin`,
    );
    expect(modelBlobKey(writeId)).toBe(`models/${writeId}.json.gz`);
  });
});
