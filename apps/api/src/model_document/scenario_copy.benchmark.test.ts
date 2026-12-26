import { performance } from 'node:perf_hooks';
import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { compactScenario } from '../event_log/compaction';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { DEFAULT_FREEZE_LEASE_MS } from '../event_log/model_fence';
import type { StateMachine } from '../event_log/scenario_replica';
import { sealBody } from '../event_log/stored_format';
import { genesis } from '../event_log/test_support';
import { ValueCounts } from '../event_log/value_counts';
import { encodeDocument, modelDocumentKey } from './document';
import { ModelCache } from './loaded_model';
import { ModelChangeService } from './model_change_service';
import { replicaCopier } from './scenario_copy';
import { buildDemoDocument } from './test_support';

/**
 * Design §15.4 at the scale target: a scenario copy whose source moved after its last
 * compaction builds the source's state and writes a fresh base while every scenario is frozen.
 * It must finish well within the 30 s freeze lease. The state is dense, 50,000 intersections ×
 * 106 weeks × 5 measures of random values (the worst case for compression), encoded as one gzip
 * level 1 block per measure, as today's snapshots are. Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';

const ROWS = 50_000;
const WEEKS = 106;
const MEASURES = ['1', '2', '3', '4', '5'];

interface DenseState {
  readonly values: Float64Array[];
}

/** One gzip block per measure behind a length table: the layout of a base. */
const denseMachine: StateMachine<DenseState> = {
  empty: () => ({ values: MEASURES.map(() => new Float64Array(ROWS * WEEKS).fill(Number.NaN)) }),
  decode: (body) => {
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const values: Float64Array[] = [];
    let offset = 4 * MEASURES.length;
    for (let measure = 0; measure < MEASURES.length; measure += 1) {
      const length = view.getUint32(4 * measure);
      const raw = gunzipSync(body.subarray(offset, offset + length));
      values.push(new Float64Array(raw.buffer, raw.byteOffset, raw.byteLength / 8));
      offset += length;
    }
    return { values };
  },
  encode: (state) => {
    const blocks = state.values.map((column) =>
      gzipSync(new Uint8Array(column.buffer, column.byteOffset, column.byteLength), { level: 1 }),
    );
    const total = 4 * blocks.length + blocks.reduce((sum, block) => sum + block.byteLength, 0);
    const body = new Uint8Array(total);
    const view = new DataView(body.buffer);
    let offset = 4 * blocks.length;
    blocks.forEach((block, measure) => {
      view.setUint32(4 * measure, block.byteLength);
      body.set(block, offset);
      offset += block.byteLength;
    });
    return body;
  },
  apply: () => {
    throw new Error('the copy benchmark appends no deltas');
  },
  rebase: (state) => state,
};

function filledCells(state: DenseState): number {
  let filled = 0;
  for (const column of state.values) {
    for (const value of column) {
      if (!Number.isNaN(value)) {
        filled += 1;
      }
    }
  }
  return filled;
}

describe.skipIf(!enabled)('scenario copy at the scale target', () => {
  it('writes the copy within the freeze lease', { timeout: 120_000 }, async () => {
    const document = buildDemoDocument({ products: 5000, locations: 10, years: 2 });
    const log = new MemoryLogStore({ initialModelVersion: 0 });
    const blobs = new MemoryBlobStore();
    const modelKey = modelDocumentKey('v1');
    await blobs.putIfAbsent(modelKey, await encodeDocument(document));
    const source = denseMachine.empty(undefined);
    for (const column of source.values) {
      for (let cell = 0; cell < column.length; cell += 1) {
        column[cell] = Math.random() * 1000;
      }
    }
    const sourceId = document.scenarios[0]!.id;
    await blobs.putIfAbsent('bases/source', sealBody(denseMachine.encode(source)));
    await log.switchModel({
      expectedHead: 0,
      nextHead: { version: 1, modelKey },
      entries: [{ ...genesis(sourceId, 1, 'bases/source'), modelKey }],
    });
    const service = new ModelChangeService({
      log,
      blobs,
      cache: new ModelCache(blobs),
      countSource: { stateCounts: () => new ValueCounts(), deltaEffects: () => [] },
      // The source moved after its compaction: the copy cannot reuse a base and writes a fresh one.
      copier: {
        ...replicaCopier(log, blobs, denseMachine, (state) => ({
          copiedValues: filledCells(state),
          copiedHolds: 0,
        })),
        compact: () => Promise.resolve(),
      },
    });

    const started = performance.now();
    const copied = await service.copyScenario('bench', sourceId, { code: 'COPY', name: 'Copy' });
    const elapsed = performance.now() - started;

    expect(copied.data.copiedValues).toBe(ROWS * WEEKS * MEASURES.length);
    expect(elapsed).toBeLessThan(DEFAULT_FREEZE_LEASE_MS / 3);
  });
  it('names the compacted source base and moves no data', { timeout: 120_000 }, async () => {
    const document = buildDemoDocument({ products: 5000, locations: 10, years: 2 });
    const log = new MemoryLogStore({ initialModelVersion: 0 });
    const blobs = new MemoryBlobStore();
    const modelKey = modelDocumentKey('v1');
    await blobs.putIfAbsent(modelKey, await encodeDocument(document));
    const source = denseMachine.empty(undefined);
    for (const column of source.values) {
      for (let cell = 0; cell < column.length; cell += 1) {
        column[cell] = Math.random() * 1000;
      }
    }
    const sourceId = document.scenarios[0]!.id;
    await blobs.putIfAbsent('bases/source', sealBody(denseMachine.encode(source)));
    await log.switchModel({
      expectedHead: 0,
      nextHead: { version: 1, modelKey },
      entries: [{ ...genesis(sourceId, 1, 'bases/source'), modelKey }],
    });
    // The admin Lambda compacts the source just before freezing, outside the hold.
    await compactScenario(log, blobs, denseMachine, sourceId);
    const keysBefore = blobs.keys().length;
    const copier = replicaCopier(
      log,
      blobs,
      denseMachine,
      (state) => ({ copiedValues: filledCells(state), copiedHolds: 0 }),
      () => ({ copiedValues: ROWS * WEEKS * MEASURES.length, copiedHolds: 0 }),
    );
    const service = new ModelChangeService({
      log,
      blobs,
      cache: new ModelCache(blobs),
      countSource: { stateCounts: () => new ValueCounts(), deltaEffects: () => [] },
      // Already compacted above: the timed call is the one that holds edits.
      copier: { ...copier, compact: () => Promise.resolve() },
    });

    const started = performance.now();
    const copied = await service.copyScenario('bench', sourceId, { code: 'COPY', name: 'Copy' });
    const elapsed = performance.now() - started;

    expect(copied.data.copiedValues).toBe(ROWS * WEEKS * MEASURES.length);
    // Only the model document was written: no base for the copy.
    expect(blobs.keys().length).toBe(keysBefore + 1);
    expect(elapsed).toBeLessThan(DEFAULT_FREEZE_LEASE_MS / 10);
  });
});
