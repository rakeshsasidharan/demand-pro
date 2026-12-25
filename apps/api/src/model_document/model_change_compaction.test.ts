import { describe, expect, it } from 'vitest';
import { CompactionRequester } from '../event_log/compaction_requests';
import { MemoryBlobStore } from '../event_log/memory_stores';
import { changeHarness } from './test_support';

describe('a model change asks for a compaction of every scenario', () => {
  it('drops a marker per scenario after the switch', async () => {
    const markers = new MemoryBlobStore();
    const requester = new CompactionRequester(markers, { newId: () => 'r' });
    const h = await changeHarness([], undefined, {
      afterChange: (ids) => requester.requestAll(ids, 'model_change'),
    });
    await h.service.createScenario('ada@example.test', { code: 'UPSIDE', name: 'Upside' });
    expect(await markers.get(`compaction-requests/${h.scenarioId}/r`)).toBeDefined();
  });

  it('is not held up by a marker that cannot be written', async () => {
    const h = await changeHarness([], undefined, {
      afterChange: () => Promise.reject(new Error('S3 is down')),
    });
    const created = await h.service.createScenario('ada@example.test', {
      code: 'UPSIDE',
      name: 'Upside',
    });
    expect(created.data.code).toBe('UPSIDE');
  });
});
