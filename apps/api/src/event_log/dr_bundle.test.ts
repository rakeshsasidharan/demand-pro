import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { runDrBundleStep, type DrBundleOutput } from '../dr_bundle_lambda';
import { setup } from './blob_test_support';
import {
  bundlePrefix,
  checkReferences,
  copyReferenced,
  exportPrefixOf,
  listManifests,
  pruneBundles,
  referencedKeysFromExport,
  writeManifest,
  type BundleManifest,
} from './dr_bundle';
import { MemoryDrBucket, MemoryLogStore } from './memory_stores';

type Scenario = Awaited<ReturnType<typeof setup>>;

/** What `ExportTableToPointInTime` writes: gzipped DynamoDB JSON lines of every item. */
async function writeExport(s: Scenario, dr: MemoryDrBucket, at: number): Promise<void> {
  const items: Array<Record<string, { S: string }>> = [];
  const tail = await s.log.tail(s.scenarioId);
  for (const entry of await s.log.range(s.scenarioId, 1, tail?.version ?? 1)) {
    items.push({
      pk: { S: `SCN#${s.scenarioId}` },
      ...(entry.blobKey === undefined ? {} : { blobKey: { S: entry.blobKey } }),
      ...(entry.modelKey === undefined ? {} : { modelKey: { S: entry.modelKey } }),
    });
  }
  const pointer = await s.log.basePointer(s.scenarioId);
  if (pointer !== undefined) {
    items.push({
      pk: { S: `SCN#${s.scenarioId}` },
      sk: { S: 'BASE' },
      blobKey: { S: pointer.blobKey },
    });
  }
  const head = await s.log.modelHead();
  items.push({ pk: { S: 'MODEL' }, sk: { S: 'HEAD' }, modelKey: { S: head.modelKey as string } });
  const lines = items.map((Item) => JSON.stringify({ Item })).join('\n');
  await dr.put(`${exportPrefixOf(at)}AWSDynamoDB/01/data/part.json.gz`, gzipSync(lines));
}

async function runBundle(s: Scenario, dr: MemoryDrBucket, now: number): Promise<DrBundleOutput> {
  const deps = { log: s.log, source: s.blobs, dr, now: () => now };
  const checked = await runDrBundleStep({ step: 'check' }, deps);
  if (!('moved' in checked) || !checked.moved) {
    return checked;
  }
  await writeExport(s, dr, checked.at);
  return runDrBundleStep(
    { step: 'finish', at: checked.at, exportArn: 'arn:export', fingerprint: checked.fingerprint },
    deps,
  );
}

const T = 1_000_000_000_000;
const DAY = 86_400_000;

describe('the daily DR bundle', () => {
  it('copies the table export and every referenced blob, and writes the manifest last', async () => {
    const h = await setup();
    await h.commit(1);
    await h.compact();
    await h.commit(2);
    const dr = new MemoryDrBucket();
    const result = await runBundle(h, dr, T);
    expect(result).toMatchObject({ done: true });

    const [manifest] = await listManifests(dr);
    expect(manifest?.keys.length).toBeGreaterThanOrEqual(3);
    for (const key of manifest?.keys ?? []) {
      expect(dr.has(key), key).toBe(true);
    }
    expect(manifest?.exportPrefix).toBe(exportPrefixOf(manifest?.at ?? 0));
    expect(dr.keys().filter((key) => key.startsWith('bundles/'))).toHaveLength(1);
  });

  it('skips an idle day and runs again once anything moved', async () => {
    const h = await setup();
    await h.commit(1);
    const dr = new MemoryDrBucket();
    await runBundle(h, dr, T);
    expect(await runBundle(h, dr, T + DAY)).toEqual({ moved: false });
    expect(await listManifests(dr)).toHaveLength(1);

    await h.commit(2);
    expect(await runBundle(h, dr, T + 2 * DAY)).toMatchObject({
      done: true,
    });
    expect(await listManifests(dr)).toHaveLength(2);
  });

  it('copies only what the bucket does not have yet', async () => {
    const h = await setup();
    const dr = new MemoryDrBucket();
    await h.commit(1);
    await runBundle(h, dr, T);
    await h.commit(2);
    const result = await runBundle(h, dr, T + DAY);
    expect(result).toMatchObject({ done: true, copied: 1 });
  });

  it('writes no manifest when a referenced blob cannot be copied', async () => {
    const h = await setup();
    await h.commit(1);
    const dr = new MemoryDrBucket();
    const deps = { log: h.log, source: h.blobs, dr, now: () => T };
    const checked = await runDrBundleStep({ step: 'check' }, deps);
    if (!('moved' in checked) || !checked.moved) {
      throw new Error('expected a bundle to be due');
    }
    await writeExport(h, dr, checked.at);
    h.blobs.faults = (point) => (point === 'blobGet' ? 'fail_before' : 'none');
    await expect(
      runDrBundleStep(
        { step: 'finish', at: checked.at, exportArn: 'x', fingerprint: checked.fingerprint },
        deps,
      ),
    ).rejects.toThrow();
    expect(await listManifests(dr)).toEqual([]);

    // A missing blob is an error too, never a bundle that cannot restore.
    h.blobs.faults = () => 'none';
    const empty = new MemoryDrBucket();
    await expect(copyReferenced(['bases/gone.bin'], h.blobs, empty)).rejects.toThrow(/missing/);
  });

  it('refuses a manifest naming a blob the bucket lacks', async () => {
    const dr = new MemoryDrBucket();
    const manifest: BundleManifest = {
      format: 1,
      at: 5,
      exportArn: 'x',
      exportPrefix: exportPrefixOf(5),
      fingerprint: { modelVersion: 1, tails: {} },
      keys: ['bases/never-copied.bin'],
    };
    await expect(writeManifest(manifest, dr)).rejects.toThrow(/not in the DR bucket/);
    expect(dr.keys()).toEqual([]);
  });

  it('keeps the last 7 bundles with their exports and the union of their keys', async () => {
    const dr = new MemoryDrBucket();
    for (let day = 1; day <= 9; day += 1) {
      const key = `bases/b${String(day)}.bin`;
      await dr.put(key, new Uint8Array([day]));
      await dr.put(`${exportPrefixOf(day)}AWSDynamoDB/01/data/p.json.gz`, new Uint8Array([day]));
      await writeManifest(
        {
          format: 1,
          at: day,
          exportArn: 'x',
          exportPrefix: exportPrefixOf(day),
          fingerprint: { modelVersion: day, tails: {} },
          keys: [key, 'models/shared.json.gz'],
        },
        (await dr.put('models/shared.json.gz', new Uint8Array([0])), dr),
      );
    }
    // An export of a failed run, with no manifest, goes too.
    await dr.put(`${exportPrefixOf(10)}AWSDynamoDB/01/data/p.json.gz`, new Uint8Array([1]));
    const result = await pruneBundles(dr);
    expect(result.keptBundles).toBe(7);
    expect(dr.keys().filter((k) => k.startsWith('bundles/'))).toHaveLength(7);
    expect(dr.has('bases/b3.bin')).toBe(true);
    expect(dr.has('bases/b2.bin')).toBe(false);
    expect(dr.has('models/shared.json.gz')).toBe(true);
    expect(dr.has(`${exportPrefixOf(2)}AWSDynamoDB/01/data/p.json.gz`)).toBe(false);
    expect(dr.has(`${exportPrefixOf(10)}AWSDynamoDB/01/data/p.json.gz`)).toBe(false);
    expect(dr.has(`${bundlePrefix(3)}manifest.json`)).toBe(true);
  });

  it('reads the references of the export, not of the live table', async () => {
    const h = await setup();
    await h.commit(1);
    const dr = new MemoryDrBucket();
    await writeExport(h, dr, 7);
    const keys = await referencedKeysFromExport(dr, exportPrefixOf(7));
    expect(keys).toContain((await h.log.modelHead()).modelKey);
    expect(keys.every((key) => /^(bases|deltas|models)\//.test(key))).toBe(true);
  });

  it('includes the change summary blobs that audit rows name (#231)', async () => {
    const dr = new MemoryDrBucket();
    const lines = [
      { pk: { S: 'AUDIT#s1#units' }, sk: { S: 'a' }, changesKey: { S: 'audit-changes/s1/x.bin' } },
      { pk: { S: 'AUDIT#s1#units' }, sk: { S: 'b' }, changes: { B: 'AAEC' } },
    ]
      .map((Item) => JSON.stringify({ Item }))
      .join('\n');
    await dr.put(`${exportPrefixOf(8)}AWSDynamoDB/01/data/part.json.gz`, gzipSync(lines));
    expect(await referencedKeysFromExport(dr, exportPrefixOf(8))).toEqual([
      'audit-changes/s1/x.bin',
    ]);
  });
});

describe('restoring a bundle (the drill, on the memory stores)', () => {
  it('a table restored from the bundle passes the reference check against the DR bucket', async () => {
    const h = await setup();
    await h.commit(1);
    await h.compact();
    await h.commit(2);
    const dr = new MemoryDrBucket();
    await runBundle(h, dr, T);
    // The source region is lost: the data bucket is gone, and the table is imported from the export.
    const restored = new MemoryLogStore({ initialModelVersion: 0 });
    restored.restore(h.log.snapshot());
    const report = await checkReferences(restored, dr);
    expect(report.missing).toEqual([]);
    expect(report.checked).toBeGreaterThanOrEqual(3);
  });

  it('the check names every blob a table references that the bucket lacks', async () => {
    const h = await setup();
    await h.commit(1);
    const report = await checkReferences(h.log, new MemoryDrBucket());
    expect(report).toEqual({ checked: 1, missing: [(await h.log.modelHead()).modelKey] });
    expect(await checkReferences(h.log, h.blobs)).toMatchObject({ missing: [] });
  });
});
