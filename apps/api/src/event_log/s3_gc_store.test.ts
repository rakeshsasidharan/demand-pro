import { describe, expect, it } from 'vitest';
import { RETIRED_AT_TAG, S3GcBlobStore } from './s3_gc_store';

interface Sent {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

function fakeClient(responses: unknown[]): {
  send: (c: unknown) => Promise<unknown>;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  return {
    sent,
    send: (command) => {
      const { constructor, input } = command as {
        constructor: { name: string };
        input: Record<string, unknown>;
      };
      sent.push({ name: constructor.name, input });
      return Promise.resolve(responses.shift() ?? {});
    },
  };
}

describe('the S3 store of the garbage collector', () => {
  it('lists every page of a prefix with the creation time', async () => {
    const client = fakeClient([
      { Contents: [{ Key: 'bases/a', LastModified: new Date(1000) }], NextContinuationToken: 't' },
      { Contents: [{ Key: 'bases/b', LastModified: new Date(2000) }] },
    ]);
    const store = new S3GcBlobStore('bucket', client);
    expect(await store.list('bases/')).toEqual([
      { key: 'bases/a', lastModified: 1000 },
      { key: 'bases/b', lastModified: 2000 },
    ]);
    expect(client.sent.map((s) => s.input['ContinuationToken'])).toEqual([undefined, 't']);
  });

  it('reads, sets and clears the retired-at tag', async () => {
    const client = fakeClient([
      { TagSet: [{ Key: RETIRED_AT_TAG, Value: '12345' }] },
      { TagSet: [] },
      { TagSet: [{ Key: 'other', Value: 'x' }] },
      {},
      {},
      {},
    ]);
    const store = new S3GcBlobStore('bucket', client);
    expect(await store.retiredAt('bases/a')).toBe(12345);
    expect(await store.retiredAt('bases/a')).toBeUndefined();
    expect(await store.retiredAt('bases/a')).toBeUndefined();
    await store.retire('bases/a', 99);
    await store.unretire('bases/a');
    await store.delete('bases/a');
    expect(client.sent.slice(3).map((s) => s.name)).toEqual([
      'PutObjectTaggingCommand',
      'PutObjectTaggingCommand',
      'DeleteObjectCommand',
    ]);
    expect(client.sent[3]?.input['Tagging']).toEqual({
      TagSet: [{ Key: RETIRED_AT_TAG, Value: '99' }],
    });
    expect(client.sent[4]?.input['Tagging']).toEqual({ TagSet: [] });
  });
});
