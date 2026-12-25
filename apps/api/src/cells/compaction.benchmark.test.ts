import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { ScenarioCubesMachine } from '../cube';
import { encodeDocument } from '../model_document/document';
import { buildDemoDocument } from '../model_document/test_support';

/**
 * Design §15.4: compaction at the memory ceiling (300k intersections, three measures, two years
 * of weeks) must fit the Lambda (3008 MB, 60 s for "model change to fresh snapshot"). The model
 * here has a tenth of the intersections, filled with random values (the worst case for
 * compression), and the measurements are scaled by ten, which is what they do: every step is a
 * pass over the dense value arrays. A compaction decodes the base it replays from, applies the
 * entries after it, and encodes; the largest memory use is the state plus the encoded base and
 * its copy for the upload. Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const SCALE = 10;
const LAMBDA_MEMORY_MB = 3008;
const BUDGET_SECONDS = 60;
const MB = 1024 * 1024;

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

describe.skipIf(!enabled)('compaction at the memory ceiling (scaled)', () => {
  it('fits 3008 MB and 60 s when scaled to 300k intersections', async () => {
    const document = buildDemoDocument({ products: 1500, locations: 20, years: 2 });
    const machine = new ScenarioCubesMachine();
    const state = machine.empty(await encodeDocument(document));
    let seed = 12345;
    for (const loaded of state.cubes.values()) {
      for (const column of loaded.values.values()) {
        for (let i = 0; i < column.length; i += 1) {
          seed = (seed * 1664525 + 1013904223) % 4294967296;
          column[i] = seed / 7;
        }
      }
    }
    const stateBytes = [...state.cubes.values()].reduce(
      (sum, loaded) => sum + loaded.cube.memoryBytes(),
      0,
    );
    const cells = [...state.cubes.values()].reduce(
      (sum, loaded) =>
        sum + loaded.structure.rowCount * loaded.structure.weekCount * loaded.measures.length,
      0,
    );

    const encodeStarted = performance.now();
    const base = machine.encode(state);
    const encodeSeconds = (performance.now() - encodeStarted) / 1000;
    const decodeStarted = performance.now();
    const decoded = machine.decode(base);
    const decodeSeconds = (performance.now() - decodeStarted) / 1000;
    expect(decoded.cubes.size).toBe(state.cubes.size);

    const seconds = (decodeSeconds + encodeSeconds) * SCALE;
    // Resident: the decoded base, then a second state's worth while the first is encoded, and
    // the encoded base twice (the concatenation and the sealed copy that is uploaded).
    const memoryMb = ((2 * stateBytes + 2 * base.length) * SCALE) / MB;
    console.info(
      `${String(cells)} cells at a tenth of the ceiling: decode ${decodeSeconds.toFixed(2)} s, encode ${encodeSeconds.toFixed(2)} s, base ${(base.length / MB).toFixed(0)} MB, state ${(stateBytes / MB).toFixed(0)} MB; x${String(SCALE)}: ${seconds.toFixed(1)} s, ${memoryMb.toFixed(0)} MB`,
    );
    expect(seconds).toBeLessThanOrEqual(BUDGET_SECONDS);
    expect(memoryMb).toBeLessThanOrEqual(LAMBDA_MEMORY_MB);
  });
});
