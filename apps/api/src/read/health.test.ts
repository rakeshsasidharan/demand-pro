import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createDatabaseHealthProbe } from './health';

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
