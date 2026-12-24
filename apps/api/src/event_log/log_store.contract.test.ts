import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalDiskSnapshotStore } from '../snapshot/snapshot_store';
import { compactScenario } from './compaction';
import { DynamoLogStore, entryItem, itemEntry } from './dynamo_log_store';
import { blobStoreOver, MAX_SWITCH_ENTRIES, type BlobStore, type LogStore } from './log_store';
import { CorruptLogError, type LogEntry } from './log_types';
import { MemoryBlobStore, MemoryLogStore } from './memory_stores';
import { changeModel } from './model_fence';
import { ScenarioReplica } from './scenario_replica';
import { S3BlobStore } from './s3_blob_store';
import { createTestTable, type TestTable } from './test_dynamo';
import { startTestS3, type TestS3 } from './test_s3';
import {
  counterMachine,
  foldHistory,
  genesis,
  increment,
  modelDocument,
  plain,
} from './test_support';

/**
 * The `LogStore` contract, run against the in-memory reference and against DynamoDB Local.
 * The protocol's tests use the memory store; this suite is what lets them stand for DynamoDB.
 * The DynamoDB half skips when no DynamoDB Local is reachable (no Docker and no
 * DEMANDPRO_TEST_DYNAMODB_URL), as the PostgreSQL integration tests do.
 */

let table: TestTable | undefined;
let s3: TestS3 | undefined;
let prefix = 0;

beforeAll(async () => {
  table = await createTestTable();
  s3 = await startTestS3();
}, 120_000);

afterAll(async () => {
  await table?.stop();
  await s3?.stop();
});

interface Subject {
  readonly name: string;
  /** A store with no entries and the model at version 1. */
  create(): LogStore | undefined;
}

const subjects: Subject[] = [
  { name: 'memory', create: () => new MemoryLogStore() },
  {
    name: 'DynamoDB Local',
    create: () =>
      table === undefined
        ? undefined
        : new DynamoLogStore({ client: table.client, tableName: table.tableName }),
  },
];

/** Scenario ids unique to one test, so DynamoDB tests sharing a table never meet. */
function scenario(name: string): string {
  prefix += 1;
  return `t${String(prefix)}-${name}`;
}

function entry(scenarioId: string, version: number, extra: Partial<LogEntry> = {}): LogEntry {
  return {
    scenarioId,
    version,
    commitId: `c-${scenarioId}-${String(version)}`,
    attempt: 1,
    epoch: 1,
    kind: version === 1 ? 'genesis' : 'delta',
    at: 1_000 + version,
    ...extra,
  };
}

describe('entry items', () => {
  it('round-trips every field, and leaves absent ones out', () => {
    const full: LogEntry = {
      scenarioId: 's',
      version: 7,
      commitId: 'c',
      attempt: 2,
      epoch: 3,
      kind: 'thaw',
      at: 5,
      payload: new Uint8Array([0, 1, 255]),
      blobKey: 'deltas/s/x.bin',
      modelKey: 'models/m.json.gz',
      freezeUntil: 9,
      user: 'u',
    };
    expect(itemEntry(entryItem(full))).toEqual(full);
    const bare = entry('s', 2);
    expect(Object.keys(entryItem(bare)).sort()).toEqual(
      ['at', 'attempt', 'commitId', 'epoch', 'kind', 'pk', 'scenarioId', 'sk', 'version'].sort(),
    );
    expect(entryItem(bare)['sk']).toEqual({ S: 'V#000000000002' });
  });

  it('refuses an item that is not an entry', () => {
    const item = entryItem(entry('s', 2));
    expect(() => itemEntry({ ...item, kind: { S: 'snapshot' } })).toThrow(CorruptLogError);
    const withoutCommit = { ...item };
    delete withoutCommit['commitId'];
    expect(() => itemEntry(withoutCommit)).toThrow(CorruptLogError);
  });
});

describe.each(subjects)('LogStore contract: $name', (subject) => {
  const store = (): LogStore => {
    const created = subject.create();
    if (created === undefined) {
      throw new Error('unreachable: skipped above');
    }
    return created;
  };
  const skip = (): boolean => subject.create() === undefined;

  it('appends only to a free version, and the tail is the newest entry', async ({
    skip: skipTest,
  }) => {
    if (skip()) skipTest();
    const log = store();
    const s = scenario('append');
    expect(await log.tail(s)).toBeUndefined();
    expect(await log.append(entry(s, 1))).toBe(true);
    expect(await log.append(entry(s, 2))).toBe(true);
    expect(await log.append({ ...entry(s, 2), commitId: 'rival' })).toBe(false);
    expect((await log.tail(s))?.commitId).toBe(`c-${s}-2`);
    expect((await log.get(s, 2))?.commitId).toBe(`c-${s}-2`);
    expect(await log.get(s, 3)).toBeUndefined();
  });

  it('keeps every field of an entry exactly', async ({ skip: skipTest }) => {
    if (skip()) skipTest();
    const log = store();
    const s = scenario('fields');
    const written = entry(s, 1, {
      kind: 'genesis',
      payload: new Uint8Array([7, 0, 9]),
      blobKey: 'bases/s/1.bin',
      modelKey: 'models/a.json.gz',
      user: 'planner@example.com',
    });
    await log.append(written);
    const frozen = entry(s, 2, { kind: 'freeze', freezeUntil: 123_456 });
    await log.append(frozen);
    expect(await log.get(s, 1)).toEqual(written);
    expect(await log.tail(s)).toEqual(frozen);
  });

  it('returns a range in order, across pages', async ({ skip: skipTest }) => {
    if (skip()) skipTest();
    const log = store();
    const s = scenario('range');
    // 24 entries of 60 KB pass DynamoDB's 1 MB page, so the query must follow its cursor.
    const payload = new Uint8Array(60 * 1024).fill(3);
    for (let version = 1; version <= 24; version += 1) {
      await log.append(entry(s, version, version === 1 ? {} : { payload }));
    }
    const all = await log.range(s, 1, 24);
    expect(all.map((e) => e.version)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect((await log.range(s, 5, 7)).map((e) => e.version)).toEqual([5, 6, 7]);
    expect(await log.range(s, 30, 40)).toEqual([]);
    expect(await log.range(s, 7, 5)).toEqual([]);
  });

  it('moves the base pointer forward only', async ({ skip: skipTest }) => {
    if (skip()) skipTest();
    const log = store();
    const s = scenario('base');
    expect(await log.basePointer(s)).toBeUndefined();
    const pointer = { scenarioId: s, version: 5, epoch: 1, blobKey: 'bases/a.bin' };
    expect(await log.advanceBase(pointer)).toBe(true);
    expect(await log.advanceBase({ ...pointer, version: 4, blobKey: 'bases/old.bin' })).toBe(false);
    expect(await log.advanceBase({ ...pointer, blobKey: 'bases/same.bin' })).toBe(false);
    expect(await log.basePointer(s)).toEqual(pointer);
    expect(
      await log.advanceBase({ ...pointer, version: 9, epoch: 2, blobKey: 'bases/b.bin' }),
    ).toBe(true);
    expect(await log.basePointer(s)).toEqual({
      scenarioId: s,
      version: 9,
      epoch: 2,
      blobKey: 'bases/b.bin',
    });
  });

  it('keeps entries readable after they are marked for expiry', async ({ skip: skipTest }) => {
    if (skip()) skipTest();
    const log = store();
    const s = scenario('expiry');
    for (let version = 1; version <= 4; version += 1) {
      await log.append(entry(s, version));
    }
    await log.expireThrough(s, 3);
    await log.expireThrough(s, 3);
    expect((await log.range(s, 1, 4)).map((e) => e.version)).toEqual([1, 2, 3, 4]);
  });
});

/**
 * Model switches change the single model head, so each store gets its own: a fresh memory
 * store, and on DynamoDB a table of its own.
 */
describe.each(subjects)('LogStore contract, model switch: $name', (subject) => {
  let log: LogStore | undefined;
  let own: TestTable | undefined;

  beforeAll(async () => {
    if (subject.name === 'memory') {
      log = new MemoryLogStore();
      return;
    }
    own = await createTestTable();
    log =
      own === undefined
        ? undefined
        : new DynamoLogStore({ client: own.client, tableName: own.tableName });
  }, 120_000);

  afterAll(async () => {
    await own?.stop();
  });

  it('switches the head and appends every entry, or does nothing at all', async ({
    skip: skipTest,
  }) => {
    if (log === undefined) skipTest();
    const store = log as LogStore;
    expect(await store.modelHead()).toEqual({ version: 1 });
    const [a, b] = [scenario('sw-a'), scenario('sw-b')];
    await store.append(entry(a, 1));
    await store.append(entry(b, 1));
    await store.append(entry(b, 2, { kind: 'freeze' }));

    // b's version 2 is taken, so the whole switch fails: no head change, no entry for a.
    const blocked = await store.switchModel({
      expectedHead: 1,
      nextHead: { version: 2, modelKey: 'models/2.json.gz' },
      entries: [entry(a, 2, { kind: 'thaw', epoch: 2 }), entry(b, 2, { kind: 'thaw', epoch: 2 })],
    });
    expect(blocked).toBe(false);
    expect(await store.modelHead()).toEqual({ version: 1 });
    expect(await store.get(a, 2)).toBeUndefined();

    const done = await store.switchModel({
      expectedHead: 1,
      nextHead: { version: 2, modelKey: 'models/2.json.gz' },
      entries: [entry(a, 2, { kind: 'thaw', epoch: 2 }), entry(b, 3, { kind: 'thaw', epoch: 2 })],
    });
    expect(done).toBe(true);
    expect(await store.modelHead()).toEqual({ version: 2, modelKey: 'models/2.json.gz' });
    expect((await store.tail(b))?.kind).toBe('thaw');

    // A switch that read an old head fails, however free its slots are.
    const stale = await store.switchModel({
      expectedHead: 1,
      nextHead: { version: 2 },
      entries: [entry(a, 3, { kind: 'thaw', epoch: 2 })],
    });
    expect(stale).toBe(false);
    expect(await store.get(a, 3)).toBeUndefined();
  });

  it('records the change that moved the head, and only on that head', async ({
    skip: skipTest,
  }) => {
    if (log === undefined) skipTest();
    const store = log as LogStore;
    const head = await store.modelHead();
    const change = {
      user: 'ada@example.test',
      entity: 'member',
      entityId: '42',
      action: 'update' as const,
      summary: { dimensionId: '1', changes: { name: { from: 'A', to: 'Alpha' } } },
    };
    expect(
      await store.switchModel({
        expectedHead: head.version,
        nextHead: { version: head.version + 1, modelKey: 'models/c1.json.gz', change },
        entries: [],
      }),
    ).toBe(true);
    expect(await store.modelHead()).toEqual({
      version: head.version + 1,
      modelKey: 'models/c1.json.gz',
      change,
    });
    // A change with no single object records a null id.
    const reorder = { ...change, entity: 'dimension', entityId: null, summary: { levels: [] } };
    await store.switchModel({
      expectedHead: head.version + 1,
      nextHead: { version: head.version + 2, change: reorder },
      entries: [],
    });
    expect((await store.modelHead()).change).toEqual(reorder);
    await store.switchModel({
      expectedHead: head.version + 2,
      nextHead: { version: head.version + 3 },
      entries: [],
    });
    expect((await store.modelHead()).change).toBeUndefined();
  });

  it('switches the largest batch one transaction allows', async ({ skip: skipTest }) => {
    if (log === undefined) skipTest();
    const store = log as LogStore;
    const head = await store.modelHead();
    const ids = Array.from({ length: MAX_SWITCH_ENTRIES }, (_, i) => scenario(`many-${String(i)}`));
    const ok = await store.switchModel({
      expectedHead: head.version,
      nextHead: { version: head.version + 1 },
      entries: ids.map((id) => entry(id, 1, { kind: 'genesis', epoch: head.version + 1 })),
    });
    expect(ok).toBe(true);
    expect((await store.modelHead()).version).toBe(head.version + 1);
    await expect(
      store.switchModel({
        expectedHead: head.version + 1,
        nextHead: { version: head.version + 2 },
        entries: [...ids, scenario('one-too-many')].map((id) => entry(id, 2, { kind: 'thaw' })),
      }),
    ).rejects.toThrow(RangeError);
  });
});

/** The blob side: the memory reference and the local disk store development uses for S3. */
describe.each([
  {
    name: 'memory',
    create: () =>
      Promise.resolve({ blobs: new MemoryBlobStore() as BlobStore, done: () => Promise.resolve() }),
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
        blobs:
          s3 === undefined
            ? (undefined as never)
            : (new S3BlobStore(s3.bucket, s3.client) as BlobStore),
        done: () => Promise.resolve(),
      }),
  },
])('BlobStore contract: $name', ({ create }) => {
  it('writes a key once and never replaces it', async () => {
    const { blobs, done } = await create();
    try {
      expect(await blobs.get('deltas/s/000000000002-w.bin')).toBeUndefined();
      expect(await blobs.putIfAbsent('deltas/s/000000000002-w.bin', new Uint8Array([1, 2]))).toBe(
        true,
      );
      expect(await blobs.putIfAbsent('deltas/s/000000000002-w.bin', new Uint8Array([9]))).toBe(
        false,
      );
      expect(await blobs.get('deltas/s/000000000002-w.bin')).toEqual(new Uint8Array([1, 2]));
    } finally {
      await done();
    }
  });

  it('lets exactly one of several concurrent writers of a key win', async () => {
    const { blobs, done } = await create();
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) =>
          blobs.putIfAbsent('bases/s/k.bin', new Uint8Array([i])),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = results.indexOf(true);
      expect(await blobs.get('bases/s/k.bin')).toEqual(new Uint8Array([winner]));
    } finally {
      await done();
    }
  });
});

describe('the protocol end to end on DynamoDB Local', () => {
  let own: TestTable | undefined;

  beforeAll(async () => {
    own = await createTestTable();
  }, 120_000);

  afterAll(async () => {
    await own?.stop();
  });

  it('concurrent replicas, a model change and compaction agree with a sequential replay', async ({
    skip: skipTest,
  }) => {
    if (own === undefined) skipTest();
    const table = own as TestTable;
    const log = new DynamoLogStore({ client: table.client, tableName: table.tableName });
    const blobs = new MemoryBlobStore();
    const scenarios = ['e2e-1', 'e2e-2'];
    for (const id of scenarios) {
      await log.append(genesis(id));
    }
    const options = { sleep: () => Promise.resolve(), freezeWaitMs: 10_000 };
    const replicas = scenarios.flatMap((id) =>
      [0, 1, 2].map(() => new ScenarioReplica(id, log, blobs, counterMachine, options)),
    );

    const edits = async (epoch: number, rounds: number): Promise<void> => {
      await Promise.all(
        replicas.flatMap((replica, index) =>
          Array.from({ length: rounds }, (_, round) =>
            replica.commit({
              epoch,
              plan: increment(`cell-${String((index + round) % 3)}`, round % 4 === 0 ? 70_000 : 0),
            }),
          ),
        ),
      );
    };
    await edits(1, 6);
    await compactScenario(log, blobs, counterMachine, 'e2e-1');

    const modelKey = 'models/v2.json';
    const changed = await changeModel(log, {
      scenarioIds: scenarios,
      modelKey,
      prepare: async (_frozenAt, nextEpoch) => {
        await blobs.putIfAbsent(modelKey, modelDocument(nextEpoch));
      },
    });
    expect(changed).toMatchObject({ status: 'changed', epoch: 2 });
    expect(await log.modelHead()).toEqual({ version: 2, modelKey });

    await edits(2, 4);
    await compactScenario(log, blobs, counterMachine, 'e2e-2');

    for (const id of scenarios) {
      const tail = await log.tail(id);
      const history = await log.range(id, 1, tail?.version ?? 0);
      expect(history.map((e) => e.version)).toEqual(history.map((_, i) => i + 1));
      const reference = await foldHistory(history, blobs);
      const fresh = new ScenarioReplica(id, log, blobs, counterMachine, options);
      const view = await fresh.read((v) => ({ state: plain(v.state), epoch: v.epoch }));
      expect(view).toEqual({ state: plain(reference.state), epoch: 2 });
      // Every increment landed exactly once: 3 replicas × (6 + 4) commits per scenario.
      const total = Object.values(view.state.cells).reduce((sum, value) => sum + value, 0);
      expect(total).toBe(30);
      expect(view.state.epochs).toEqual([2]);
    }
  }, 120_000);
});
