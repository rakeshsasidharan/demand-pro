import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  editOf,
  holdOf,
  leavesOf,
  replicaHarness,
  type ReplicaHarness,
  type ReplicaInstance,
  weeksOf,
} from '../cells/replica_test_support';
import { baseValueCounts, scenarioCountSource } from '../cube';
import { compactScenario } from '../event_log/compaction';
import { countsAt, ValueCounts } from '../event_log/value_counts';
import { openBody } from '../event_log/stored_format';
import { cubesCopier } from './cubes_copier';
import { ModelCache } from './loaded_model';
import { ModelChangeService } from './model_change_service';
import { ModelError } from '../model/errors';
import { ScenarioCubesMachine } from '../cube';

const ACTOR = 'ada@example.test';

/** The counts of the values a replica holds, counted cell by cell: what the sections must equal. */
async function recount(instance: ReplicaInstance, scenarioId: string): Promise<ValueCounts> {
  return instance.registry.read(scenarioId, (view) => {
    const counts = new ValueCounts();
    for (const loaded of view.state.cubes.values()) {
      const { rowCount, weekCount, rowIds } = loaded.structure;
      for (const [measureId, column] of loaded.values) {
        for (let row = 0; row < rowCount; row += 1) {
          let count = 0;
          for (let week = 0; week < weekCount; week += 1) {
            if (!Number.isNaN(column[row * weekCount + week])) {
              count += 1;
            }
          }
          counts.add(measureId, rowIds[row] as string, count);
        }
      }
    }
    return counts;
  });
}

async function logged(h: ReplicaHarness): Promise<ValueCounts> {
  const tail = await h.log.tail(h.scenarioId);
  return countsAt(h.log, h.blobs, scenarioCountSource, h.scenarioId, tail?.version ?? 1);
}

function serviceOf(h: ReplicaHarness): ModelChangeService {
  let writes = 0;
  return new ModelChangeService({
    log: h.log,
    blobs: h.blobs,
    cache: new ModelCache(h.blobs),
    countSource: scenarioCountSource,
    newId: () => `w${String((writes += 1))}`,
    retryDelayMs: 1,
    copier: cubesCopier(h.log, h.blobs, new ScenarioCubesMachine()),
  });
}

describe('value counts of the scenario formats', () => {
  it('start empty: a scenario with no values counts nothing', async () => {
    const h = await replicaHarness();
    expect((await logged(h)).rows()).toEqual([]);
  });

  it('follow edits through the delta effects, as a recount of the cells does', async () => {
    const h = await replicaHarness();
    const instance = h.instance();
    const [first, second] = leavesOf(h.document, 'PRODUCT') as [string, string];
    const location = leavesOf(h.document, 'LOCATION')[0] as string;
    const [week1, week2] = weeksOf(h.document) as [string, string];
    const edit = (product: string, period: string, value: number | null, expected: number | null) =>
      instance.edits.edit(editOf(h, { product, location, period, value, expected }));
    await edit(first, week1, 10, null);
    await edit(first, week2, 20, null);
    await edit(second, week1, 30, null);
    await edit(first, week1, 11, 10);
    await edit(first, week2, null, 20);
    await instance.holds.setHeld(holdOf(h, { product: second, location, period: week1 }, true));

    const expected = await recount(instance, h.scenarioId);
    expect(expected.totals().get(h.forecastId)).toBe(2);
    expect((await logged(h)).rows()).toEqual(expected.rows());
  });

  it('are recounted into a base when it is written, and equal the counts of the log before it', async () => {
    const h = await replicaHarness();
    const instance = h.instance();
    const product = leavesOf(h.document, 'PRODUCT')[0] as string;
    const location = leavesOf(h.document, 'LOCATION')[0] as string;
    const [week1, week2] = weeksOf(h.document) as [string, string];
    await instance.edits.edit(
      editOf(h, { product, location, period: week1, value: 7, expected: null }),
    );
    await instance.edits.edit(
      editOf(h, { product, location, period: week2, value: 8, expected: null }),
    );
    const before = await logged(h);
    const result = await compactScenario(h.log, h.blobs, new ScenarioCubesMachine(), h.scenarioId);
    expect(result.advanced).toBe(true);
    const base = await h.log.basePointer(h.scenarioId);
    const body = openBody('base', (await h.blobs.get(base?.blobKey as string)) as Uint8Array).body;
    expect(baseValueCounts(body).rows()).toEqual(before.rows());
    expect((await logged(h)).rows()).toEqual(before.rows());
    expect(before.totals().get(h.forecastId)).toBe(2);
  });

  it('match a recount after any sequence of edits and clears (property)', async () => {
    const weeks = (await replicaHarness()).document;
    const weekCount = weeksOf(weeks).length;
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            product: fc.nat(3),
            week: fc.nat(weekCount - 1),
            value: fc.option(fc.integer({ min: 1, max: 500 }), { nil: null }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        async (steps) => {
          const h = await replicaHarness();
          const instance = h.instance();
          const products = leavesOf(h.document, 'PRODUCT');
          const location = leavesOf(h.document, 'LOCATION')[0] as string;
          const periods = weeksOf(h.document);
          const current = new Map<string, number | null>();
          for (const step of steps) {
            const product = products[step.product % products.length] as string;
            const period = periods[step.week] as string;
            const key = `${product}|${period}`;
            await instance.edits.edit(
              editOf(h, {
                product,
                location,
                period,
                value: step.value,
                expected: current.get(key) ?? null,
              }),
            );
            current.set(key, step.value);
          }
          expect((await logged(h)).rows()).toEqual((await recount(instance, h.scenarioId)).rows());
        },
      ),
      { numRuns: 15 },
    );
  }, 60_000);
});

describe('the model-change guards on the real count source', () => {
  it('refuse to delete a measure that holds values, and count none for one that holds none', async () => {
    const h = await replicaHarness();
    const instance = h.instance();
    const product = leavesOf(h.document, 'PRODUCT')[0] as string;
    const location = leavesOf(h.document, 'LOCATION')[0] as string;
    const week = weeksOf(h.document)[0] as string;
    await instance.edits.edit(
      editOf(h, { product, location, period: week, value: 5, expected: null }),
    );
    const service = serviceOf(h);
    const refused = await service.deleteMeasure(ACTOR, h.forecastId).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(refused).toBeInstanceOf(ModelError);
    expect((refused as ModelError).statusCode).toBe(409);
    expect(
      (refused as ModelError).details as { blocking: Array<{ kind: string; count?: number }> },
    ).toMatchObject({
      blocking: expect.arrayContaining([
        expect.objectContaining({ kind: 'measure_values', count: 1 }),
      ]) as unknown,
    });
    // UNITS holds no values, so values do not block it (a worksheet still uses it).
    const other = await service.deleteMeasure(ACTOR, h.unitsId).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(
      ((other as ModelError).details as { blocking: Array<{ kind: string }> }).blocking.map(
        (entry) => entry.kind,
      ),
    ).not.toContain('measure_values');
  });

  it('copy a scenario with its values and holds, counting them from the copy base', async () => {
    const h = await replicaHarness();
    const instance = h.instance();
    const [first, second] = leavesOf(h.document, 'PRODUCT') as [string, string];
    const location = leavesOf(h.document, 'LOCATION')[0] as string;
    const [week1, week2] = weeksOf(h.document) as [string, string];
    await instance.edits.edit(
      editOf(h, { product: first, location, period: week1, value: 5, expected: null }),
    );
    await instance.edits.edit(
      editOf(h, { product: second, location, period: week2, value: 6, expected: null }),
    );
    await instance.holds.setHeld(holdOf(h, { product: first, location, period: week1 }, true));
    const service = serviceOf(h);
    const copied = await service.copyScenario(ACTOR, h.scenarioId, { code: 'COPY', name: 'Copy' });
    expect(copied.data.copiedValues).toBe(2);
    expect((await h.log.modelHead()).change).toMatchObject({
      action: 'copy',
      summary: { copiedValues: 2, copiedHolds: 1 },
    });
    const copyCounts = await countsAt(
      h.log,
      h.blobs,
      scenarioCountSource,
      copied.data.scenario.id,
      1,
    );
    expect(copyCounts.rows()).toEqual((await logged(h)).rows());
  });
});
