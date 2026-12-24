import { describe, expect, it } from 'vitest';
import { S3DrBucket } from './s3_dr_bucket';

interface Sent {
  readonly name: string;
  readonly input: Record<string, unknown>;
}

function fakeClient(respond: (sent: Sent) => unknown): {
  send: (command: unknown) => Promise<unknown>;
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
      const entry = { name: constructor.name, input };
      sent.push(entry);
      const result = respond(entry);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
}

describe('the DR bucket in S3', () => {
  it('copies a blob server-side from the data bucket, and reports a missing source', async () => {
    const missing = Object.assign(new Error('gone'), { name: 'NoSuchKey' });
    const client = fakeClient(({ input }) => (input['Key'] === 'bases/gone' ? missing : {}));
    const dr = new S3DrBucket('dr', 'data', client);
    const source = {
      get: () => Promise.resolve(undefined),
      putIfAbsent: () => Promise.resolve(true),
    };
    expect(await dr.copyFrom(source, 'bases/a')).toBe(true);
    expect(await dr.copyFrom(source, 'bases/gone')).toBe(false);
    expect(client.sent[0]?.input).toMatchObject({
      Bucket: 'dr',
      Key: 'bases/a',
      CopySource: 'data/bases/a',
    });
  });

  it('checks existence without reading the object', async () => {
    const notFound = Object.assign(new Error('nf'), { name: 'NotFound' });
    const client = fakeClient(({ input }) => (input['Key'] === 'bases/no' ? notFound : {}));
    const dr = new S3DrBucket('dr', 'data', client);
    expect(await dr.exists('bases/yes')).toBe(true);
    expect(await dr.exists('bases/no')).toBe(false);
    expect(client.sent.map((s) => s.name)).toEqual(['HeadObjectCommand', 'HeadObjectCommand']);
  });

  it('lists every page and deletes in batches of 1000', async () => {
    let page = 0;
    const client = fakeClient(({ name }) => {
      if (name === 'ListObjectsV2Command') {
        page += 1;
        return page === 1
          ? { Contents: [{ Key: 'a' }], NextContinuationToken: 't' }
          : { Contents: [{ Key: 'b' }] };
      }
      return {};
    });
    const dr = new S3DrBucket('dr', 'data', client);
    expect(await dr.list('')).toEqual(['a', 'b']);
    const keys = Array.from({ length: 2500 }, (_, i) => `k${String(i)}`);
    await dr.delete(keys);
    const deletes = client.sent.filter((s) => s.name === 'DeleteObjectsCommand');
    expect(deletes).toHaveLength(3);
    expect((deletes[2]?.input['Delete'] as { Objects: unknown[] }).Objects).toHaveLength(500);
  });
});
