import type { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSnapshotStore,
  InMemorySnapshotStore,
  LocalDiskSnapshotStore,
  S3SnapshotStore,
  type S3Like,
  type SnapshotStore,
} from './snapshot_store';

class FakeS3Error extends Error {
  public constructor(
    name: string,
    public readonly $metadata: { httpStatusCode: number },
  ) {
    super(name);
    this.name = name;
  }
}

/** An in-memory S3 that enforces the conditional-write headers like the real service. */
class FakeS3 implements S3Like {
  public readonly objects = new Map<string, { body: Buffer; etag: string }>();
  public readonly sent: Array<Record<string, unknown>> = [];
  private counter = 0;

  public send(command: GetObjectCommand | PutObjectCommand): Promise<unknown> {
    const input = command.input as unknown as Record<string, unknown>;
    this.sent.push({ type: command.constructor.name, ...input });
    const key = input['Key'] as string;
    if (command.constructor.name === 'GetObjectCommand') {
      const found = this.objects.get(key);
      if (found === undefined) {
        return Promise.reject(new FakeS3Error('NoSuchKey', { httpStatusCode: 404 }));
      }
      return Promise.resolve({
        ETag: found.etag,
        Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(found.body)) },
      });
    }
    const existing = this.objects.get(key);
    if (input['IfNoneMatch'] === '*' && existing !== undefined) {
      return Promise.reject(new FakeS3Error('PreconditionFailed', { httpStatusCode: 412 }));
    }
    if (input['IfMatch'] !== undefined && existing?.etag !== input['IfMatch']) {
      return Promise.reject(new FakeS3Error('PreconditionFailed', { httpStatusCode: 412 }));
    }
    this.counter += 1;
    this.objects.set(key, {
      body: Buffer.from(input['Body'] as string | Buffer),
      etag: `"e${this.counter}"`,
    });
    return Promise.resolve({});
  }
}

function contract(name: string, make: () => Promise<SnapshotStore>): void {
  describe(`${name} contract`, () => {
    let store: SnapshotStore;
    beforeEach(async () => {
      store = await make();
    });

    it('returns undefined for a missing key and the bytes for a written one', async () => {
      expect(await store.get('a/b.bin')).toBeUndefined();
      expect(await store.put('a/b.bin', Buffer.from([1, 2, 3]))).toBe(true);
      expect((await store.get('a/b.bin'))?.body).toEqual(Buffer.from([1, 2, 3]));
    });

    it('stores strings as UTF-8', async () => {
      await store.put('p.json', '{"é":1}');
      expect((await store.get('p.json'))?.body.toString('utf8')).toBe('{"é":1}');
    });

    it('does not overwrite with ifAbsent', async () => {
      expect(await store.put('k.bin', 'first', { ifAbsent: true })).toBe(true);
      expect(await store.put('k.bin', 'second', { ifAbsent: true })).toBe(false);
      expect((await store.get('k.bin'))?.body.toString()).toBe('first');
    });

    it('lets exactly one of several concurrent ifAbsent writers win', async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          store.put('race.bin', `writer-${i}`, { ifAbsent: true }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('replaces only when ifMatch still holds', async () => {
      await store.put('latest.json', 'v1');
      const first = await store.get('latest.json');
      expect(await store.put('latest.json', 'v2', { ifMatch: first?.etag ?? '' })).toBe(true);
      // The tag of v1 is stale now.
      expect(await store.put('latest.json', 'v3', { ifMatch: first?.etag ?? '' })).toBe(false);
      expect((await store.get('latest.json'))?.body.toString()).toBe('v2');
    });

    it('rejects keys that are not plain relative paths', async () => {
      for (const key of ['', '/abs', '../up', 'a/../b', 'a//b', 'a b', 'a/./b']) {
        await expect(store.get(key), key).rejects.toThrow(RangeError);
        await expect(store.put(key, 'x'), key).rejects.toThrow(RangeError);
      }
    });
  });
}

contract('S3SnapshotStore', () => Promise.resolve(new S3SnapshotStore('bucket', new FakeS3())));

describe('S3SnapshotStore requests', () => {
  it('sends the bucket, key and conditional headers', async () => {
    const s3 = new FakeS3();
    const store = new S3SnapshotStore('demandpro-dev-snapshots', s3);
    await store.put('snapshots/1/1/latest.json', '{}', {
      ifAbsent: true,
      contentType: 'application/json',
    });
    const tag = (await store.get('snapshots/1/1/latest.json'))?.etag ?? '';
    await store.put('snapshots/1/1/latest.json', '{}', { ifMatch: tag });
    expect(s3.sent[0]).toMatchObject({
      Bucket: 'demandpro-dev-snapshots',
      Key: 'snapshots/1/1/latest.json',
      IfNoneMatch: '*',
      ContentType: 'application/json',
    });
    expect(s3.sent[2]).toMatchObject({ IfMatch: tag });
  });

  it('treats a 409 conditional conflict as a lost race and rethrows other errors', async () => {
    const conflict: S3Like = {
      send: () =>
        Promise.reject(new FakeS3Error('ConditionalRequestConflict', { httpStatusCode: 409 })),
    };
    expect(await new S3SnapshotStore('b', conflict).put('k', 'x', { ifAbsent: true })).toBe(false);
    const broken: S3Like = {
      send: () => Promise.reject(new FakeS3Error('AccessDenied', { httpStatusCode: 403 })),
    };
    await expect(new S3SnapshotStore('b', broken).put('k', 'x')).rejects.toThrow('AccessDenied');
    await expect(new S3SnapshotStore('b', broken).get('k')).rejects.toThrow('AccessDenied');
  });

  it('reads a missing body as absent', async () => {
    const empty: S3Like = { send: () => Promise.resolve({}) };
    expect(await new S3SnapshotStore('b', empty).get('k')).toBeUndefined();
  });
});

describe('LocalDiskSnapshotStore', () => {
  let root = '';
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'demandpro-snapshots-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  contract('LocalDiskSnapshotStore', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'demandpro-snapshots-contract-'));
    return new LocalDiskSnapshotStore(directory);
  });

  it('leaves no temporary files behind, also after a lost ifAbsent race', async () => {
    const store = new LocalDiskSnapshotStore(root);
    await store.put('snapshots/1/1/1-1.bin', 'a', { ifAbsent: true });
    await store.put('snapshots/1/1/1-1.bin', 'b', { ifAbsent: true });
    expect(await readdir(join(root, 'snapshots', '1', '1'))).toEqual(['1-1.bin']);
  });
});

describe('createSnapshotStore', () => {
  it('uses S3 when SNAPSHOTS_BUCKET is set', () => {
    expect(
      createSnapshotStore({ SNAPSHOTS_BUCKET: 'bucket', AWS_REGION: 'us-west-2' }),
    ).toBeInstanceOf(S3SnapshotStore);
  });

  it('uses the local disk in development', () => {
    expect(createSnapshotStore({ SNAPSHOT_DIR: '/tmp/x' })).toBeInstanceOf(LocalDiskSnapshotStore);
    expect(createSnapshotStore({})).toBeInstanceOf(LocalDiskSnapshotStore);
  });

  it('refuses the local disk in production, where a missing bucket is a misconfiguration', () => {
    expect(() => createSnapshotStore({ NODE_ENV: 'production' })).toThrow(/SNAPSHOTS_BUCKET/);
  });
});

describe('InMemorySnapshotStore', () => {
  it('stores objects and returns them with a changing tag', async () => {
    const store = new InMemorySnapshotStore();
    expect(await store.get('a/b')).toBeUndefined();
    expect(await store.put('a/b', 'one')).toBe(true);
    const first = await store.get('a/b');
    expect(first?.body.toString()).toBe('one');
    expect(await store.put('a/b', Buffer.from('two'))).toBe(true);
    const second = await store.get('a/b');
    expect(second?.body.toString()).toBe('two');
    expect(second?.etag).not.toBe(first?.etag);
  });

  it('honours the conditional writes like S3', async () => {
    const store = new InMemorySnapshotStore();
    expect(await store.put('k', 'x', { ifAbsent: true })).toBe(true);
    expect(await store.put('k', 'y', { ifAbsent: true })).toBe(false);
    const tag = (await store.get('k'))?.etag as string;
    expect(await store.put('k', 'z', { ifMatch: 'stale' })).toBe(false);
    expect(await store.put('k', 'z', { ifMatch: tag })).toBe(true);
    expect((await store.get('k'))?.body.toString()).toBe('z');
    expect(await store.put('missing', 'z', { ifMatch: tag })).toBe(false);
  });

  it('refuses keys that could leave the store', () => {
    const store = new InMemorySnapshotStore();
    expect(() => store.put('../x', 'y')).toThrow(RangeError);
    expect(() => store.get('a//b')).toThrow(RangeError);
  });
});
