import type { S3Event } from 'aws-lambda';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { insertRandomModel, type RandomModel } from '../cube/random_model';
import { loadScenarioCube, weekIndexByPeriod, type LoadedCube } from '../cube/load_from_db';
import { processSnapshotRequests } from '../snapshot_lambda';
import { catchUpCube } from './catch_up';
import { CubeRegistry } from './cube_registry';
import {
  latestPointerKey,
  snapshotKey,
  SNAPSHOT_REQUEST_PREFIX,
  type LatestPointer,
} from './snapshot_format';
import {
  readLatestSnapshot,
  requestSnapshot,
  writeLoadedSnapshot,
  writeSnapshot,
} from './snapshot_service';
import type { PutOptions, SnapshotStore, StoredObject } from './snapshot_store';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const database = await createTestDatabase();

/** An in-memory store with the same conditional semantics as S3. */
class MemoryStore implements SnapshotStore {
  public readonly objects = new Map<string, { body: Buffer; etag: string }>();
  public failGets = false;
  private counter = 0;

  public get(key: string): Promise<StoredObject | undefined> {
    if (this.failGets) {
      return Promise.reject(new Error('store offline'));
    }
    const found = this.objects.get(key);
    return Promise.resolve(found === undefined ? undefined : { ...found });
  }

  public put(key: string, body: Buffer | string, options: PutOptions = {}): Promise<boolean> {
    const existing = this.objects.get(key);
    if (options.ifAbsent === true && existing !== undefined) {
      return Promise.resolve(false);
    }
    if (options.ifMatch !== undefined && existing?.etag !== options.ifMatch) {
      return Promise.resolve(false);
    }
    this.counter += 1;
    this.objects.set(key, { body: Buffer.from(body), etag: `e${this.counter}` });
    return Promise.resolve(true);
  }

  public keys(prefix: string): string[] {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix));
  }
}

describe.skipIf(database === undefined)('cube snapshots and version catch-up', () => {
  let db: TestDatabase;
  let model: RandomModel;
  let pool: pg.Pool;
  let target: { cubeId: string; scenarioId: string };
  let intersections: string[];
  let store: MemoryStore;
  let events: Array<{ event: string; fields: Record<string, unknown> }>;

  const log = (event: string, fields: Record<string, unknown>): void => {
    events.push({ event, fields });
  };

  function registry(
    options: Partial<ConstructorParameters<typeof CubeRegistry>[0]> = {},
  ): CubeRegistry {
    return new CubeRegistry({ pool, store, maxScenarios: 2, log, ...options });
  }

  /** What `PATCH /cells` (#18) does inside its transaction, minus the spread. */
  async function commitEdit(
    changes: ReadonlyArray<{
      measure: string;
      intersection: string;
      week: number;
      value: number | null;
    }>,
    client: pg.PoolClient | pg.Pool = pool,
  ): Promise<number> {
    const own = 'release' in client ? undefined : await (client as pg.Pool).connect();
    const connection = own ?? (client as pg.PoolClient);
    try {
      if (own !== undefined) {
        await own.query('BEGIN');
      }
      const bumped = await connection.query<{ version: string }>(
        'UPDATE scenario_version SET version = version + 1 WHERE scenario_id = $1 RETURNING version',
        [target.scenarioId],
      );
      const version = Number(bumped.rows[0]?.version);
      for (const change of changes) {
        await connection.query(
          `INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value, version)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (scenario_id, measure_id, intersection_id, period_id)
           DO UPDATE SET value = EXCLUDED.value, version = EXCLUDED.version`,
          [
            target.scenarioId,
            model.measureIds[change.measure],
            change.intersection,
            model.weeks[change.week],
            change.value,
            version,
          ],
        );
      }
      if (own !== undefined) {
        await own.query('COMMIT');
      }
      return version;
    } finally {
      own?.release();
    }
  }

  async function truth(): Promise<LoadedCube> {
    return loadScenarioCube(pool, target);
  }

  function expectSameValues(actual: LoadedCube, expected: LoadedCube): void {
    expect(actual.structure.rowIds).toEqual(expected.structure.rowIds);
    expect(actual.version).toBe(expected.version);
    for (const [id, column] of expected.values) {
      expect(Array.from(actual.values.get(id) ?? [], String)).toEqual(Array.from(column, String));
    }
  }

  beforeAll(async () => {
    db = database!;
    pool = db.pool;
    model = await insertRandomModel(pool, 20260202);
    target = { cubeId: model.cubeId, scenarioId: model.scenarioId };
    const rows = await pool.query<{ id: string }>(
      'SELECT id FROM intersection WHERE cube_id = $1 ORDER BY id',
      [model.cubeId],
    );
    intersections = rows.rows.map((row) => row.id);
  });
  afterAll(async () => {
    await db.drop();
  });
  beforeEach(() => {
    store = new MemoryStore();
    events = [];
  });

  it('writes a snapshot with a pointer and reads it back identical to the database', async () => {
    const result = await writeSnapshot(pool, store, target);
    expect(result).toMatchObject({ written: true, pointerUpdated: true });
    expect(result.key).toBe(snapshotKey(target, result.modelVersion, result.scenarioVersion));
    const pointer = JSON.parse(
      store.objects.get(latestPointerKey(target))?.body.toString() ?? '{}',
    ) as LatestPointer;
    expect(pointer.key).toBe(result.key);

    const snapshot = await readLatestSnapshot(store, target);
    const expected = await truth();
    expect(snapshot?.header.rowIds).toEqual([...expected.structure.rowIds]);
    for (const [id, column] of expected.values) {
      expect(Array.from(snapshot?.values.get(id) ?? [], String)).toEqual(
        Array.from(column, String),
      );
    }
  });

  it('does not clobber an existing snapshot or move the pointer backwards', async () => {
    await writeSnapshot(pool, store, target);
    const again = await writeSnapshot(pool, store, target);
    expect(again).toMatchObject({ written: false, pointerUpdated: false });

    // An older snapshot written late (a slow writer) must not win the pointer.
    const older = await truth();
    const newerVersion = await commitEdit([
      { measure: 'A', intersection: intersections[0] as string, week: 0, value: 1 },
    ]);
    const newer = await writeSnapshot(pool, store, target);
    expect(newer.scenarioVersion).toBe(newerVersion);
    const late = await writeLoadedSnapshot(store, target, older);
    expect(late.pointerUpdated).toBe(false);
    const pointer = JSON.parse(
      store.objects.get(latestPointerKey(target))?.body.toString() ?? '{}',
    ) as LatestPointer;
    expect(pointer.scenarioVersion).toBe(newerVersion);
  });

  it('lets concurrent writers converge on one snapshot', async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, () => writeSnapshot(pool, store, target)),
    );
    expect(results.filter((result) => result.written)).toHaveLength(1);
    const snapshot = await readLatestSnapshot(store, target);
    expect(snapshot).toBeDefined();
  });

  it('treats a missing, foreign or damaged snapshot as absent or invalid', async () => {
    expect(await readLatestSnapshot(store, target)).toBeUndefined();
    await writeSnapshot(pool, store, target);
    // A pointer naming a key outside the target's prefix is ignored.
    store.objects.set(latestPointerKey(target), {
      body: Buffer.from(
        JSON.stringify({
          key: 'snapshots/9/9/1-1.bin',
          modelVersion: 1,
          scenarioVersion: 1,
          writtenAt: 'x',
        }),
      ),
      etag: 'forged',
    });
    expect(await readLatestSnapshot(store, target)).toBeUndefined();
  });

  describe('two instances', () => {
    it('converge after interleaved edits through version catch-up', async () => {
      const a = registry();
      const b = registry();
      await a.acquire(target);
      await b.acquire(target);

      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 1, value: 111 },
      ]);
      // Instance A applies the first edit; instance B has not looked yet.
      const versionAfterFirst = (await a.acquire(target)).loaded.version;
      await commitEdit([
        { measure: 'A', intersection: intersections[1] as string, week: 2, value: 222 },
        { measure: 'B', intersection: intersections[0] as string, week: 1, value: null },
      ]);
      const secondA = await a.acquire(target);
      const secondB = await b.acquire(target);
      await commitEdit([
        { measure: 'W', intersection: intersections[2] as string, week: 3, value: 333 },
      ]);
      const thirdB = await b.acquire(target);
      const thirdA = await a.acquire(target);

      const expected = await truth();
      expect(versionAfterFirst).toBeLessThan(secondA.loaded.version);
      expectSameValues(secondA.loaded, secondB.loaded);
      expectSameValues(thirdA.loaded, expected);
      expectSameValues(thirdB.loaded, expected);
      // Cached aggregates were invalidated by the catch-up, not served stale.
      const root = thirdA.loaded.structure.dimensions.map(() => 0);
      const measure = model.measureIds['A'] as string;
      expect(thirdA.loaded.cube.cell(measure, root, 0)).toBe(expected.cube.cell(measure, root, 0));
      expect(secondB.loaded.cube.cell(measure, root, 0)).toBe(
        thirdA.loaded.cube.cell(measure, root, 0),
      );
    });

    it('converge when edits arrive in many small commits', async () => {
      const a = registry();
      const b = registry();
      await a.acquire(target);
      for (let step = 0; step < 6; step += 1) {
        await commitEdit([
          {
            measure: 'A',
            intersection: intersections[step % intersections.length] as string,
            week: step,
            value: 1000 + step,
          },
        ]);
        await (step % 2 === 0 ? a : b).acquire(target);
      }
      const expected = await truth();
      expectSameValues((await a.acquire(target)).loaded, expected);
      expectSameValues((await b.acquire(target)).loaded, expected);
    });
  });

  describe('cold start', () => {
    it('loads the latest snapshot and catches up the rows committed after it', async () => {
      await writeSnapshot(pool, store, target);
      await commitEdit([
        { measure: 'A', intersection: intersections[3] as string, week: 4, value: 444 },
        { measure: 'B', intersection: intersections[4] as string, week: 5, value: 555 },
      ]);
      const entry = await registry().acquire(target);
      expect(events.find((e) => e.event === 'cube.loaded')?.fields['source']).toBe('snapshot');
      expectSameValues(entry.loaded, await truth());
      // The snapshot stays at its own version: only the catch-up moved the cube.
      expect((await readLatestSnapshot(store, target))?.header.scenarioVersion).toBeLessThan(
        entry.loaded.version,
      );
    });

    it('falls back to the database and asks for a snapshot when none exists', async () => {
      const entry = await registry().acquire(target);
      expect(events.find((e) => e.event === 'cube.loaded')?.fields['source']).toBe('database');
      expectSameValues(entry.loaded, await truth());
      await vi.waitFor(() => {
        expect(store.keys(SNAPSHOT_REQUEST_PREFIX)).toHaveLength(1);
      });
    });

    it('falls back to the database when the snapshot is corrupt or the store is down', async () => {
      await writeSnapshot(pool, store, target);
      const pointer = JSON.parse(
        store.objects.get(latestPointerKey(target))?.body.toString() ?? '{}',
      ) as LatestPointer;
      store.objects.set(pointer.key, { body: Buffer.from('garbage'), etag: 'bad' });
      const entry = await registry().acquire(target);
      expect(events.some((e) => e.event === 'snapshot.unusable')).toBe(true);
      expectSameValues(entry.loaded, await truth());

      events = [];
      store.failGets = true;
      const offline = await registry().acquire(target);
      expect(events.some((e) => e.event === 'snapshot.unusable')).toBe(true);
      expectSameValues(offline.loaded, await truth());
    });

    it('ignores a snapshot that is ahead of the database', async () => {
      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 0, value: 9 },
      ]);
      await writeSnapshot(pool, store, target);
      // Simulate a restore to an earlier state: the scenario version goes back.
      await pool.query('UPDATE scenario_version SET version = version - 1 WHERE scenario_id = $1', [
        target.scenarioId,
      ]);
      try {
        const entry = await registry().acquire(target);
        expect(events.find((e) => e.event === 'cube.loaded')?.fields['source']).toBe('database');
        expectSameValues(entry.loaded, await truth());
      } finally {
        await pool.query(
          'UPDATE scenario_version SET version = version + 1 WHERE scenario_id = $1',
          [target.scenarioId],
        );
      }
    });

    it('shares one load between concurrent requests', async () => {
      await writeSnapshot(pool, store, target);
      const instance = registry();
      const entries = await Promise.all(Array.from({ length: 5 }, () => instance.acquire(target)));
      expect(events.filter((e) => e.event === 'cube.loaded')).toHaveLength(1);
      expect(new Set(entries.map((entry) => entry.loaded)).size).toBe(1);
    });
  });

  describe('model version', () => {
    it('forces a reload, from the database when the new snapshot is not there yet', async () => {
      await writeSnapshot(pool, store, target);
      const instance = registry();
      const before = await instance.acquire(target);
      const rowsBefore = before.loaded.structure.rowCount;

      // A model change: a new intersection, a model_version bump, no snapshot yet.
      const leaves = await pool.query<{ id: string }>(
        `SELECT m.id FROM member m WHERE m.dimension_id = $1 AND m.is_leaf ORDER BY m.id`,
        [model.dimensionIds[0]],
      );
      const others = await pool.query<{ id: string }>(
        `SELECT m.id FROM member m WHERE m.dimension_id = $1 AND m.is_leaf ORDER BY m.id`,
        [model.dimensionIds[1]],
      );
      let added = false;
      for (const left of leaves.rows) {
        for (const right of others.rows) {
          const exists = await pool.query(
            'SELECT 1 FROM intersection WHERE cube_id = $1 AND member_ids = ARRAY[$2::bigint,$3::bigint]',
            [target.cubeId, left.id, right.id],
          );
          if (exists.rowCount === 0 && !added) {
            await pool.query(
              'INSERT INTO intersection (cube_id, member_ids) VALUES ($1, ARRAY[$2::bigint,$3::bigint])',
              [target.cubeId, left.id, right.id],
            );
            added = true;
          }
        }
      }
      expect(added).toBe(true);
      await pool.query('UPDATE model_version SET version = version + 1 WHERE id = 1');

      events = [];
      const after = await instance.acquire(target);
      expect(events.some((e) => e.event === 'cube.reload')).toBe(true);
      expect(events.find((e) => e.event === 'cube.loaded')?.fields['source']).toBe('database');
      expect(after.loaded.structure.rowCount).toBe(rowsBefore + 1);
      expect(after.loaded.modelVersion).toBe(before.loaded.modelVersion + 1);
      expectSameValues(after.loaded, await truth());

      // After the model change writes its snapshot, a cold start uses it again.
      await writeSnapshot(pool, store, target);
      events = [];
      await registry().acquire(target);
      expect(events.find((e) => e.event === 'cube.loaded')?.fields['source']).toBe('snapshot');
    });
  });

  describe('snapshot requests', () => {
    it('drops one marker after a catch-up of more cells than the threshold, then rate-limits', async () => {
      const instance = registry({ snapshotRequestCells: 2 });
      await instance.acquire(target);
      await vi.waitFor(() => expect(store.keys(SNAPSHOT_REQUEST_PREFIX)).toHaveLength(1));
      store.objects.clear();
      await commitEdit(
        [0, 1, 2].map((week) => ({
          measure: 'A',
          intersection: intersections[0] as string,
          week,
          value: 70 + week,
        })),
      );
      let now = 1_000_000;
      const timed = registry({ snapshotRequestCells: 2, now: () => now });
      await timed.acquire(target); // cold load: asks once
      await vi.waitFor(() => expect(store.keys(SNAPSHOT_REQUEST_PREFIX)).toHaveLength(1));
      await commitEdit(
        [0, 1, 2].map((week) => ({
          measure: 'A',
          intersection: intersections[1] as string,
          week,
          value: 80 + week,
        })),
      );
      await timed.acquire(target); // big catch-up inside the interval: no second marker
      expect(store.keys(SNAPSHOT_REQUEST_PREFIX)).toHaveLength(1);
      now += 61_000;
      await commitEdit(
        [0, 1, 2].map((week) => ({
          measure: 'A',
          intersection: intersections[2] as string,
          week,
          value: 90 + week,
        })),
      );
      await timed.acquire(target);
      await vi.waitFor(() => expect(store.keys(SNAPSHOT_REQUEST_PREFIX)).toHaveLength(2));
    });

    it('does not ask for a snapshot after a small catch-up', async () => {
      const instance = registry({ snapshotRequestCells: 1000 });
      await writeSnapshot(pool, store, target);
      await instance.acquire(target);
      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 0, value: 5 },
      ]);
      await instance.acquire(target);
      expect(store.keys(SNAPSHOT_REQUEST_PREFIX)).toHaveLength(0);
    });

    it('survives a failing marker write', async () => {
      const failing = registry({
        requestSnapshot: () => Promise.reject(new Error('s3 down')),
      });
      const entry = await failing.acquire(target);
      expect(entry.loaded.structure.rowCount).toBeGreaterThan(0);
      await vi.waitFor(() =>
        expect(events.some((e) => e.event === 'snapshot.request_failed')).toBe(true),
      );
    });
  });

  describe('catching up', () => {
    it('pages through a large burst of changes without skipping or repeating rows', async () => {
      const loaded = await truth();
      const weekOfPeriod = weekIndexByPeriod(loaded.structure);
      const changes = intersections.slice(0, 5).flatMap((intersection, i) =>
        [0, 1, 2, 3].map((week) => ({
          measure: 'B',
          intersection,
          week,
          value: i * 10 + week,
        })),
      );
      // Several commits, so versions interleave with the page boundaries.
      for (let from = 0; from < changes.length; from += 4) {
        await commitEdit(changes.slice(from, from + 4));
      }
      const result = await catchUpCube(pool, loaded, weekOfPeriod, target.scenarioId, 3);
      expect(result.applied).toBe(changes.length);
      expectSameValues(loaded, await truth());
      // Already current: nothing to do.
      expect((await catchUpCube(pool, loaded, weekOfPeriod, target.scenarioId)).applied).toBe(0);
    });

    it('applies cleared cells as null', async () => {
      const loaded = await truth();
      const weekOfPeriod = weekIndexByPeriod(loaded.structure);
      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 0, value: 12 },
      ]);
      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 0, value: null },
      ]);
      await catchUpCube(pool, loaded, weekOfPeriod, target.scenarioId);
      const row = loaded.structure.rowOf.get(intersections[0] as string) as number;
      expect(loaded.cube.baseValue(model.measureIds['A'] as string, row, 0)).toBeNull();
    });

    it('refuses to catch up a cube that is ahead of the database', async () => {
      const loaded = await truth();
      loaded.cube.version = loaded.version + 5;
      await expect(
        catchUpCube(pool, loaded, weekIndexByPeriod(loaded.structure), target.scenarioId),
      ).rejects.toThrow(/ahead|scenario version/);
    });

    it('catches up inside the edit transaction after the lock, seeing other instances’ commits', async () => {
      const instance = registry();
      await instance.acquire(target);
      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 2, value: 4242 },
      ]);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [Number(target.scenarioId)]);
        const entry = await instance.catchUpInTransaction(target, client);
        const row = entry.loaded.structure.rowOf.get(intersections[0] as string) as number;
        expect(entry.loaded.cube.baseValue(model.measureIds['A'] as string, row, 2)).toBe(4242);
        const current = await client.query<{ version: string }>(
          'SELECT version FROM scenario_version WHERE scenario_id = $1',
          [target.scenarioId],
        );
        expect(entry.loaded.version).toBe(Number(current.rows[0]?.version));
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    });

    it('rebuilds a cube whose catch-up failed halfway instead of serving it', async () => {
      const instance = registry();
      await instance.acquire(target);
      await commitEdit([
        { measure: 'A', intersection: intersections[0] as string, week: 1, value: 5 },
      ]);
      // Passes the two version reads, then fails while reading the changed rows.
      let calls = 0;
      const broken = {
        query: (text: string, values?: unknown[]) => {
          calls += 1;
          return calls <= 2
            ? pool.query(text, values)
            : Promise.reject(new Error('connection reset'));
        },
      } as unknown as pg.PoolClient;
      await expect(instance.catchUpInTransaction(target, broken)).rejects.toThrow(
        /connection reset/,
      );
      expect(instance.size).toBe(0);
      expectSameValues((await instance.acquire(target)).loaded, await truth());
    });

    it('evicts the least recently used scenario beyond maxScenarios', async () => {
      const second = await pool.query<{ id: string }>(
        `INSERT INTO scenario (code, name) VALUES ('S2', 'S2') RETURNING id`,
      );
      const third = await pool.query<{ id: string }>(
        `INSERT INTO scenario (code, name) VALUES ('S3', 'S3') RETURNING id`,
      );
      const instance = registry({ maxScenarios: 2 });
      await instance.acquire(target);
      await instance.acquire({ cubeId: model.cubeId, scenarioId: second.rows[0]?.id ?? '' });
      await instance.acquire({ cubeId: model.cubeId, scenarioId: third.rows[0]?.id ?? '' });
      expect(instance.size).toBe(2);
      instance.evict({ cubeId: model.cubeId, scenarioId: third.rows[0]?.id ?? '' });
      expect(instance.size).toBe(1);
    });

    it('reports an unknown scenario', async () => {
      await expect(
        registry().acquire({ cubeId: model.cubeId, scenarioId: '999999' }),
      ).rejects.toThrow(/unknown scenario/);
    });
  });

  describe('snapshot Lambda', () => {
    const event = (...keys: string[]): S3Event =>
      ({
        Records: keys.map((key) => ({
          s3: { object: { key } },
        })),
      }) as unknown as S3Event;

    it('writes one snapshot per cube × scenario for any number of markers', async () => {
      await requestSnapshot(store, target);
      await requestSnapshot(store, target);
      const markers = store.keys(SNAPSHOT_REQUEST_PREFIX);
      expect(markers).toHaveLength(2);
      const lines: string[] = [];
      const result = await processSnapshotRequests(
        event(...markers, 'snapshot-requests/junk.txt'),
        {
          pool,
          store,
          log: (line) => lines.push(line),
        },
      );
      expect(result.written).toHaveLength(1);
      expect(result.ignored).toEqual(['snapshot-requests/junk.txt']);
      expect(await readLatestSnapshot(store, target)).toBeDefined();
      expect(lines.some((line) => line.includes('snapshot written'))).toBe(true);
    });

    it('decodes URL-encoded S3 keys', async () => {
      const key = `snapshot-requests/${target.cubeId}/${target.scenarioId}/a%2Db.json`;
      const result = await processSnapshotRequests(event(key), { pool, store });
      expect(result.written).toHaveLength(1);
    });

    it('fails the invocation, after trying every marker, so Lambda retries', async () => {
      await expect(
        processSnapshotRequests(
          event(
            'snapshot-requests/999999/999999/x.json',
            `snapshot-requests/${target.cubeId}/${target.scenarioId}/y.json`,
          ),
          { pool, store },
        ),
      ).rejects.toThrow(/1 snapshot\(s\) failed/);
      // The valid target was still written.
      expect(await readLatestSnapshot(store, target)).toBeDefined();
    });
  });
});
