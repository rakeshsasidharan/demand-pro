import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildDemoDocument } from '../model_document/test_support';
import { editOf, leavesOf, queryOf, replicaHarness, weeksOf } from './replica_test_support';

describe('concurrent commits from several replicas', () => {
  it('never lose an update to different cells', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        async (instances, perInstance) => {
          const harness = await replicaHarness(buildDemoDocument({ products: 20 }));
          const products = leavesOf(harness.document, 'PRODUCT');
          const locations = leavesOf(harness.document, 'LOCATION');
          const weeks = weeksOf(harness.document);
          const workers = Array.from({ length: instances }, () =>
            harness.instance({ maxAttempts: 500 }),
          );
          const cells = workers.flatMap((_, worker) =>
            Array.from({ length: perInstance }, (_, n) => ({
              worker,
              product: products[worker * perInstance + n] as string,
              location: locations[0] as string,
              week: weeks[n] as string,
              value: 1000 + worker * 10 + n,
            })),
          );
          const results = await Promise.all(
            workers.map(async (instance, worker) => {
              const mine = cells.filter((cell) => cell.worker === worker);
              const out = [];
              for (const cell of mine) {
                out.push(
                  await instance.edits.edit(
                    editOf(harness, {
                      product: cell.product,
                      location: cell.location,
                      period: cell.week,
                      value: cell.value,
                      expected: null,
                    }),
                  ),
                );
              }
              return out;
            }),
          );
          expect(results.flat().every((result) => result.rejected.length === 0)).toBe(true);

          const tail = await harness.log.tail(harness.scenarioId);
          expect(tail?.version).toBe(1 + cells.length);
          const entries = await harness.log.range(harness.scenarioId, 1, 1 + cells.length);
          expect(entries.map((entry) => entry.version)).toEqual(
            Array.from({ length: 1 + cells.length }, (_, i) => i + 1),
          );
          const fresh = harness.instance();
          for (const cell of cells) {
            const answer = await fresh.queries.query(
              queryOf(harness, [{ product: cell.product, location: cell.location }], [cell.week]),
            );
            expect(answer.values).toEqual([[[cell.value]]]);
          }
        },
      ),
      { numRuns: 8 },
    );
  }, 60_000);

  it('let exactly one of several writers of the same cell win, the others see a conflict', async () => {
    const harness = await replicaHarness();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const workers = Array.from({ length: 4 }, () => harness.instance({ maxAttempts: 500 }));
    const results = await Promise.all(
      workers.map((instance, index) =>
        instance.edits.edit(
          editOf(harness, { product, location, period: week, value: 10 + index, expected: null }),
        ),
      ),
    );
    expect(results.filter((result) => result.applied.length === 1)).toHaveLength(1);
    const losers = results.filter((result) => result.rejected.length === 1);
    expect(losers).toHaveLength(3);
    expect(losers.every((result) => result.rejected[0]?.reason === 'conflict')).toBe(true);
    expect((await harness.log.tail(harness.scenarioId))?.version).toBe(2);
  });

  it('interleave edits and holds without losing either', async () => {
    const harness = await replicaHarness();
    const [first, second] = leavesOf(harness.document, 'PRODUCT') as [string, string];
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const editor = harness.instance({ maxAttempts: 500 });
    const holder = harness.instance({ maxAttempts: 500 });
    const { holdOf } = await import('./replica_test_support');
    await Promise.all([
      editor.edits.edit(
        editOf(harness, { product: first, location, period: week, value: 5, expected: null }),
      ),
      holder.holds.setHeld(holdOf(harness, { product: second, location, period: week }, true)),
    ]);
    const fresh = harness.instance();
    const answer = await fresh.queries.query(
      queryOf(
        harness,
        [
          { product: first, location },
          { product: second, location },
        ],
        [week],
      ),
    );
    expect(answer.values[0]?.[0]?.[0]).toBe(5);
    expect(answer.cellFlags[1]?.[0]?.[0]).toBeGreaterThan(0);
    expect(answer.versions.scenario).toBe(3);
  });
});
