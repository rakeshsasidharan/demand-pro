import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createDatabaseHealthProbe, createModelHeadHealthProbe } from './health';

function poolWith(query: () => Promise<unknown>): pg.Pool {
  return { query } as unknown as pg.Pool;
}

describe('createDatabaseHealthProbe', () => {
  it('is ok when the database answers and the cube is loaded', async () => {
    const probe = createDatabaseHealthProbe(poolWith(async () => ({ rows: [] })));
    await expect(probe.check()).resolves.toBe('ok');
  });

  it('is resuming while the cube is loading, without touching the database', async () => {
    let queried = false;
    const probe = createDatabaseHealthProbe(
      poolWith(async () => {
        queried = true;
      }),
      { isCubeLoaded: () => false },
    );
    await expect(probe.check()).resolves.toBe('resuming');
    expect(queried).toBe(false);
  });

  it('is resuming when the connection fails', async () => {
    const probe = createDatabaseHealthProbe(
      poolWith(async () => {
        throw new Error('connection refused');
      }),
    );
    await expect(probe.check()).resolves.toBe('resuming');
  });

  it('is resuming when the database does not answer within the timeout', async () => {
    const probe = createDatabaseHealthProbe(
      poolWith(() => new Promise(() => undefined)),
      { timeoutMs: 20 },
    );
    await expect(probe.check()).resolves.toBe('resuming');
  });
});

describe('createModelHeadHealthProbe', () => {
  it('is ok once the model head answers', async () => {
    let reads = 0;
    const probe = createModelHeadHealthProbe({
      modelHead: () => {
        reads += 1;
        return Promise.resolve({ version: 3 });
      },
    });
    await expect(probe.check()).resolves.toBe('ok');
    expect(reads).toBe(1);
  });

  it('is resuming only while the cube loads, without reading the head', async () => {
    let reads = 0;
    const probe = createModelHeadHealthProbe(
      {
        modelHead: () => {
          reads += 1;
          return Promise.resolve({ version: 3 });
        },
      },
      { isCubeLoaded: () => false },
    );
    await expect(probe.check()).resolves.toBe('resuming');
    expect(reads).toBe(0);
  });

  it('reports a failing head read as an error, never as a wake-up', async () => {
    const probe = createModelHeadHealthProbe({
      modelHead: () => Promise.reject(new Error('throttled')),
    });
    await expect(probe.check()).rejects.toThrow('throttled');
  });
});
