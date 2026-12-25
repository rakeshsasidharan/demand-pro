import { describe, expect, it } from 'vitest';
import {
  editOf,
  holdOf,
  leavesOf,
  queryOf,
  replicaHarness,
  rootOf,
  weeksOf,
} from './replica_test_support';

describe('the cell services on the scenario replica', () => {
  it('answers a query with versions, values and editability', async () => {
    const harness = await replicaHarness();
    const { queries } = harness.instance();
    const weeks = weeksOf(harness.document);
    const result = await queries.query(
      queryOf(
        harness,
        [
          {
            product: leavesOf(harness.document, 'PRODUCT')[0] as string,
            location: leavesOf(harness.document, 'LOCATION')[0] as string,
          },
        ],
        [weeks[0] as string],
      ),
    );
    expect(result.versions).toEqual({ model: 1, scenario: 1 });
    expect(result.values).toEqual([[[null]]]);
    expect(result.meta[0]?.[0]?.editable).toBe(true);
  });

  it('commits an edit as one version that another instance sees', async () => {
    const harness = await replicaHarness();
    const first = harness.instance();
    const second = harness.instance();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const read = queryOf(harness, [{ product, location }], [week]);
    await second.queries.query(read);

    const result = await first.edits.edit(
      editOf(harness, { product, location, period: week, value: 42, expected: null }),
      'ann@example.com',
    );
    expect(result.versions).toEqual({ model: 1, scenario: 2 });
    expect(result.applied).toHaveLength(1);
    expect(result.rejected).toEqual([]);

    expect((await first.queries.query(read)).values).toEqual([[[42]]]);
    const seen = await second.queries.query(read);
    expect(seen.versions.scenario).toBe(2);
    expect(seen.values).toEqual([[[42]]]);
    const entry = await harness.log.get(harness.scenarioId, 2);
    expect(entry?.user).toBe('ann@example.com');
    expect(entry?.kind).toBe('delta');
  });

  it('rejects an edit whose expected value is stale, as today', async () => {
    const harness = await replicaHarness();
    const { edits } = harness.instance();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await edits.edit(
      editOf(harness, { product, location, period: week, value: 5, expected: null }),
    );
    const result = await edits.edit(
      editOf(harness, { product, location, period: week, value: 9, expected: null }),
    );
    expect(result.applied).toEqual([]);
    expect(result.rejected[0]).toMatchObject({ reason: 'conflict', currentValue: 5 });
    expect(result.versions.scenario).toBe(2);
  });

  it('writes nothing on a dry run', async () => {
    const harness = await replicaHarness();
    const { edits } = harness.instance();
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const result = await edits.edit(
      editOf(
        harness,
        { product, location, period: week, value: 5, expected: null },
        { dryRun: true },
      ),
    );
    expect(result.applied).toHaveLength(1);
    expect(result.versions.scenario).toBe(1);
    expect(await harness.log.tail(harness.scenarioId)).toMatchObject({ version: 1 });
  });

  it('keeps held cells out of an aggregate spread, on every instance', async () => {
    const harness = await replicaHarness();
    const first = harness.instance();
    const second = harness.instance();
    const [heldProduct, otherProduct] = leavesOf(harness.document, 'PRODUCT') as [string, string];
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const result = await first.holds.setHeld(
      holdOf(harness, { product: heldProduct, location, period: week }, true),
    );
    expect(result.versions.scenario).toBe(2);
    expect(result.results).toEqual([{ index: 0, leafCount: 1 }]);

    const read = queryOf(
      harness,
      [
        { product: heldProduct, location },
        { product: otherProduct, location },
      ],
      [week],
    );
    const flags = (await second.queries.query(read)).cellFlags;
    expect(flags[0]?.[0]?.[0]).toBeGreaterThan(0);
    expect(flags[1]?.[0]?.[0]).toBe(0);

    const release = await second.holds.setHeld(
      holdOf(harness, { product: heldProduct, location, period: week }, false),
    );
    expect(release.versions.scenario).toBe(3);
    expect((await first.queries.query(read)).cellFlags[0]?.[0]?.[0]).toBe(0);
  });

  it('spreads an aggregate edit over its leaves in one entry', async () => {
    const harness = await replicaHarness();
    const { edits, queries } = harness.instance();
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    const all = rootOf(harness.document, 'PRODUCT');
    const result = await edits.edit(
      editOf(harness, { product: all, location, period: week, value: 1200, expected: null }),
    );
    expect(result.applied[0]?.leafCount).toBe(12);
    expect(result.versions.scenario).toBe(2);
    const read = queryOf(harness, [{ product: all, location }], [week]);
    expect((await queries.query(read)).values).toEqual([[[1200]]]);
  });

  it('puts a payload over the inline limit in a blob that other instances replay', async () => {
    const harness = await replicaHarness();
    const writer = harness.instance({ inlineLimitBytes: 128 });
    const reader = harness.instance();
    const location = rootOf(harness.document, 'LOCATION');
    const all = rootOf(harness.document, 'PRODUCT');
    const time = harness.document.dimensions.find((d) => d.kind === 'time');
    const year = time?.members.ids[1] as string;
    const result = await writer.edits.edit(
      editOf(harness, { product: all, location, period: year, value: 123457, expected: null }),
    );
    expect(result.applied).toHaveLength(1);
    const entry = await harness.log.get(harness.scenarioId, 2);
    expect(entry?.blobKey).toMatch(/^deltas\//);
    expect(entry?.payload).toBeUndefined();
    const read = queryOf(harness, [{ product: all, location }], [year]);
    expect((await reader.queries.query(read)).values).toEqual([[[123457]]]);
  });

  it('answers 404 for a scenario without a log and 409 while a model change holds it', async () => {
    const harness = await replicaHarness();
    const { queries } = harness.instance();
    await expect(
      queries.query({ ...queryOf(harness, [], []), scenarioId: '999' }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'not_found' });

    const tail = await harness.log.tail(harness.scenarioId);
    await harness.log.append({
      scenarioId: harness.scenarioId,
      version: (tail?.version ?? 0) + 1,
      commitId: 'freeze-1',
      attempt: 1,
      epoch: 1,
      kind: 'freeze',
      at: Date.now(),
      freezeUntil: Date.now() + 60_000,
    });
    const frozen = harness.instance({ maxAttempts: 2 });
    const product = leavesOf(harness.document, 'PRODUCT')[0] as string;
    const location = leavesOf(harness.document, 'LOCATION')[0] as string;
    const week = weeksOf(harness.document)[0] as string;
    await expect(
      frozen.edits.edit(
        editOf(harness, { product, location, period: week, value: 1, expected: null }),
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'model_changing' });
  }, 20_000);
});
