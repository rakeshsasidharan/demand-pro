import type { S3Event } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import { processCompactionRequests } from '../compaction_lambda';
import {
  CompactionRequester,
  compactionRequestKey,
  parseCompactionRequestKey,
} from '../event_log/compaction_requests';
import { MemoryBlobStore } from '../event_log/memory_stores';
import { ScenarioRegistry } from './scenario_registry';
import { ReplicaCellEditService, ReplicaCellQueryService } from './replica_cell_services';
import {
  activeReasons,
  editOf,
  leavesOf,
  queryOf,
  replicaHarness,
  weeksOf,
} from './replica_test_support';
import { ScenarioCubesMachine } from '../cube';

function event(...keys: string[]): S3Event {
  return {
    Records: keys.map((key) => ({ s3: { object: { key: encodeURIComponent(key) } } })),
  } as unknown as S3Event;
}

describe('compaction requests', () => {
  it('names the scenario in the marker key and nothing else', () => {
    const key = compactionRequestKey('42', 'abc-123');
    expect(key).toBe('compaction-requests/42/abc-123');
    expect(parseCompactionRequestKey(key)).toBe('42');
    expect(parseCompactionRequestKey('compaction-requests/x/abc')).toBeUndefined();
    expect(parseCompactionRequestKey('snapshot-requests/42/abc')).toBeUndefined();
    expect(parseCompactionRequestKey('compaction-requests/42/../abc/d')).toBeUndefined();
  });

  it('drops one marker per scenario per interval and survives a failing store', async () => {
    const markers = new MemoryBlobStore();
    let time = 0;
    let n = 0;
    const requester = new CompactionRequester(markers, {
      intervalMs: 1000,
      now: () => time,
      newId: () => `r${String((n += 1))}`,
    });
    expect(await requester.request('1', 'import')).toBe(true);
    expect(await requester.request('1', 'import')).toBe(false);
    expect(await requester.request('2', 'model_change')).toBe(true);
    time = 1500;
    expect(await requester.request('1', 'catch_up')).toBe(true);
    expect(await markers.get('compaction-requests/1/r1')).toBeDefined();

    markers.faults = () => 'fail_before';
    time = 5000;
    expect(await requester.request('3', 'import')).toBe(false);
    markers.faults = () => 'none';
    expect(await requester.request('3', 'import')).toBe(true);
  });
});

describe('the compaction handler', () => {
  it('compacts each named scenario once and ignores other keys', async () => {
    const harness = await replicaHarness();
    const { edits } = harness.instance();
    await edits.edit(
      editOf(harness, {
        product: leavesOf(harness.document, 'PRODUCT')[0] as string,
        location: leavesOf(harness.document, 'LOCATION')[0] as string,
        period: weeksOf(harness.document)[0] as string,
        value: 5,
        expected: null,
      }),
    );
    const deps = { log: harness.log, blobs: harness.blobs, machine: new ScenarioCubesMachine() };
    const key = (id: string) => compactionRequestKey(harness.scenarioId, id);
    const result = await processCompactionRequests(
      event(key('a'), key('b'), 'imports/x.csv'),
      deps,
    );
    expect(result.ignored).toEqual(['imports/x.csv']);
    expect(result.compacted).toHaveLength(1);
    expect(result.compacted[0]).toMatchObject({ scenarioId: harness.scenarioId, advanced: true });
    const again = await processCompactionRequests(event(key('c')), deps);
    expect(again.compacted[0]?.advanced).toBe(false);
  });

  it('fails the batch after trying every scenario, so Lambda retries it', async () => {
    const harness = await replicaHarness();
    harness.log.faults = (point) => (point === 'tail' ? 'fail_before' : 'none');
    const deps = { log: harness.log, blobs: harness.blobs, machine: new ScenarioCubesMachine() };
    await expect(
      processCompactionRequests(event(compactionRequestKey(harness.scenarioId, 'a')), deps),
    ).rejects.toBeInstanceOf(AggregateError);
  });
});

describe('the registry trigger', () => {
  it('asks for a compaction once a replica ran past its base by enough cells', async () => {
    const harness = await replicaHarness();
    const markers = new MemoryBlobStore();
    const put = vi.spyOn(markers, 'putIfAbsent');
    const registry = new ScenarioRegistry(harness.log, harness.blobs, new ScenarioCubesMachine(), {
      compaction: new CompactionRequester(markers),
      compactionCells: 3,
      replica: { sleep: () => Promise.resolve() },
    });
    const edits = new ReplicaCellEditService(registry, activeReasons);
    const queries = new ReplicaCellQueryService(registry);
    const product = leavesOf(harness.document, 'PRODUCT');
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const weeks = weeksOf(harness.document);
    for (let i = 0; i < 2; i += 1) {
      await edits.edit(
        editOf(harness, {
          product: product[i] as string,
          location,
          period: weeks[0] as string,
          value: 1,
          expected: null,
        }),
      );
    }
    expect(put).not.toHaveBeenCalled();
    await edits.edit(
      editOf(harness, {
        product: product[2] as string,
        location,
        period: weeks[0] as string,
        value: 1,
        expected: null,
      }),
    );
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]?.[0]).toMatch(`compaction-requests/${harness.scenarioId}/`);
    await queries.query(queryOf(harness, [], []));
    expect(put).toHaveBeenCalledTimes(1);
  });
});
