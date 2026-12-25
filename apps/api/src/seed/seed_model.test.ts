import { describe, expect, it } from 'vitest';
import { MemoryReasonStore } from '../cells/reason_store';
import type { DocumentStores } from '../document_app';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { FIXTURE_DIRECTORY } from '../import_pipeline/test_support';
import { MemoryImportJobStore } from '../import_pipeline/memory_job_store';
import { DocumentReadService } from '../model_document/document_read_service';
import { ModelCache } from '../model_document/loaded_model';
import { seedDemoModel } from './seed_model';

function emptyStores(initialModelVersion: number): DocumentStores {
  return {
    log: new MemoryLogStore({ initialModelVersion }),
    blobs: new MemoryBlobStore(),
    audit: new MemoryAuditStore(),
    reasons: new MemoryReasonStore(),
    jobs: new MemoryImportJobStore(),
  };
}

describe('seedDemoModel', () => {
  it.each([0, 1])(
    'writes the model document, the bases and a worksheet into an empty environment (initial version %i)',
    async (initial) => {
      const stores = emptyStores(initial);
      const summary = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
      expect(summary.seeded).toBe(true);
      expect(summary.scenarios).toBeGreaterThan(0);
      expect(summary.intersections).toBeGreaterThan(0);
      expect(summary.values).toBeGreaterThan(0);

      const read = new DocumentReadService({
        log: stores.log,
        cache: new ModelCache(stores.blobs),
      });
      const model = await read.getModel();
      expect(model.modelVersion).toBeGreaterThan(initial + 1);
      expect(model.cubes.length).toBeGreaterThan(0);
      const { worksheets } = await read.listWorksheets();
      expect(worksheets.map((worksheet) => worksheet.name)).toEqual(['Demand review']);
      // Every scenario's log starts from its genesis and has moved on with the imports.
      const scenarios = model.scenarios;
      const tails = await Promise.all(scenarios.map((s) => stores.log.tail(s.id)));
      expect(tails.every((tail) => tail !== undefined)).toBe(true);
    },
    60_000,
  );

  it('does nothing when the environment already has a model', async () => {
    const stores = emptyStores(0);
    await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    const head = await stores.log.modelHead();
    const again = await seedDemoModel(stores, { directory: FIXTURE_DIRECTORY });
    expect(again).toEqual({ seeded: false, scenarios: 0, intersections: 0, values: 0 });
    expect(await stores.log.modelHead()).toEqual(head);
  }, 60_000);
});
