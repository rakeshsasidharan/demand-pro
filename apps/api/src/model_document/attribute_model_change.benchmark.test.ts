import { performance } from 'node:perf_hooks';
import { median, recordResult } from '@demandpro/bench';
import { describe, expect, it, vi } from 'vitest';
import { scaleDocument } from '../attribute_cube/test_support';
import { attributeHarness } from './attribute_test_support';

/**
 * Tech spec §12, "Model change, edits held while it runs": a typical admin change on the
 * attribute model at the scale target (50,000 main items with 10 attributes, 50,000
 * intersections, a worksheet of 10 row attributes) takes 0.2 to 0.3 s from the freeze to the
 * switch. The change runs `prepare`: validating document N+1 and the transition, guarding the
 * value counts, encoding and writing the document. The stores are in memory, so the writes of
 * S3 and DynamoDB (the document is about 1 MB gzip) come on top. Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const MODEL_CHANGE_MS = 300;
const SAMPLES = 7;

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

describe.skipIf(!enabled)('a model change at the scale target', () => {
  it('holds edits for the time of a typical admin change', async () => {
    const { document, product } = scaleDocument();
    const harness = await attributeHarness([], document);
    const periods = document.dimensions.flatMap((dimension) =>
      dimension.kind === 'time' ? [dimension.members.ids] : [],
    )[0] as string[];
    const measureId = document.measures[0]?.id as string;
    const rows = document.worksheets[0]?.rows ?? [];

    async function time(change: () => Promise<unknown>): Promise<number> {
      const started = performance.now();
      await change();
      return performance.now() - started;
    }

    const worksheets: number[] = [];
    for (let at = 0; at < SAMPLES; at += 1) {
      worksheets.push(
        await time(() =>
          harness.service.createWorksheet('admin@example.test', {
            name: `Benchmark ${String(at)}`,
            rows,
            measureIds: [measureId],
            horizon: { startPeriodId: periods[0] as string, endPeriodId: periods.at(-1) as string },
            defaultView: { rowDepth: 1, timeDepth: 2 },
          }),
        ),
      );
    }

    // A main items file that moves one product to another value of an attribute (D29).
    const category = product.attributes.find((attribute) => attribute.code === 'CATEGORY');
    const code = product.mainItems.codes[0] as string;
    const name = product.mainItems.names[0] as string;
    const imports: number[] = [];
    for (let at = 0; at < SAMPLES; at += 1) {
      const value = category?.values.codes[(at + 1) % (category.values.codes.length - 1)] as string;
      imports.push(
        await time(async () => {
          const result = await harness.service.importMainItems(
            'admin@example.test',
            product.id,
            `code,name,CATEGORY\n${code},${name},${value}\n`,
          );
          expect(result.data.ok).toBe(true);
        }),
      );
    }

    const worst = Math.max(median(worksheets), median(imports));
    console.info(
      `model change: new worksheet ${median(worksheets).toFixed(0)} ms, main items file ${median(imports).toFixed(0)} ms`,
    );
    recordResult(
      'model_change_hold',
      worst,
      `new worksheet of 10 row attributes (${median(worksheets).toFixed(0)} ms) and a one-row main items file (${median(imports).toFixed(0)} ms) on 50000 main items × 10 attributes, median of ${String(SAMPLES)}, memory stores`,
    );
    expect(worst).toBeLessThanOrEqual(MODEL_CHANGE_MS);
  });
});
