import { describe, expect, it } from 'vitest';
import { createModelHeadHealthProbe } from './health';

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
