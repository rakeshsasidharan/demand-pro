import { performance } from 'node:perf_hooks';
import { recordResult } from '@demandpro/bench';
import { describe, expect, it } from 'vitest';
import { randomCube } from '../cube/test_support';
import { decodeSnapshot, encodeSnapshot } from './snapshot_format';

/**
 * Tech spec §12: a Lambda cold start at the scale target, including catch-up, takes 5 s or
 * less. The snapshot download, gunzip and parse are the part of it that scales with cube size:
 * 50k intersections × 106 weeks × 5 measures (about 212 MB). Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const SNAPSHOT_DECODE_BUDGET_MS = 3000;

describe.skipIf(!enabled)('snapshot benchmark: 50k intersections x 106 weeks x 5 measures', () => {
  const fixture = randomCube({
    seed: 43,
    dimensionCount: 2,
    maxDepth: 6,
    maxFanOut: 6,
    years: 2,
    weeksPerYear: 53,
    targetRows: 50_000,
    nullShare: 0.02,
    aggregations: {
      m1: { default: 'sum' },
      m2: { default: 'sum' },
      m3: { default: 'sum' },
      m4: { default: 'average' },
      m5: { default: 'sum' },
    },
  });

  it('decodes a full-size snapshot within the cold-start budget', async () => {
    const encoded = await encodeSnapshot({
      cubeId: '1',
      scenarioId: '1',
      modelVersion: 1,
      scenarioVersion: 1,
      structure: fixture.structure,
      values: fixture.values,
    });
    const timings: number[] = [];
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      const decoded = await decodeSnapshot(encoded);
      timings.push(performance.now() - started);
      expect(decoded.values.size).toBe(5);
    }
    timings.sort((a, b) => a - b);
    const median = timings[1] as number;
    console.info(
      `snapshot: ${(encoded.length / 1e6).toFixed(1)} MB compressed, decode median ${median.toFixed(0)} ms`,
    );
    recordResult(
      'cold_start',
      median,
      `snapshot download-side decode of ${(encoded.length / 1e6).toFixed(0)} MB, 50k intersections × 106 weeks × 5 measures, median of 3 (catch-up and S3 transfer add to it)`,
    );
    expect(median).toBeLessThan(SNAPSHOT_DECODE_BUDGET_MS);
  });
});
