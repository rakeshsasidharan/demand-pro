import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { IssueLog } from '../import/report';
import { LAMBDA_BUDGET_SECONDS } from '../import';
import type {
  AttributeModelDocument,
  StandardAttributeDimension,
  TimeAttributeDimension,
} from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import { buildDemoDocument } from '../model_document/test_support';
import { importHarness, nextJobId } from './test_support';
import { scanValuesFile } from './values_scan';
import { diskValuesSource } from './values_source';
import { attributeValuesTarget } from './values_target';

/**
 * Design §15.3 and §16: a value import of one whole scenario at the scale target (5,000
 * products × 10 locations = 50,000 intersections × 105 weeks × 5 measures: 250,000 lines and
 * 26M cells, about 125 MB) finishes inside the import Lambda's limits. Run with
 * `pnpm test:bench` (DEMANDPRO_BENCH=1); the stores are in memory, so the figures leave out the
 * S3 and DynamoDB round trips §15.3 estimated separately (reads at 63-81 MB/s).
 *
 * The Lambda is estimated from this machine's time with the factor §16.3 measured: Lambda runs
 * the parser 2.9 times slower than an Apple M-series laptop. The limits are the 15 minutes of
 * the function (13 minutes budget, `LAMBDA_BUDGET_SECONDS`) and its 3,008 MB of memory.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const LAMBDA_SLOWDOWN = 2.9;
const LAMBDA_MEMORY_BYTES = 3_008 * 1024 * 1024;
const MEASURE_COUNT = 5;

vi.setConfig({ testTimeout: 1_800_000, hookTimeout: 1_800_000 });

function scaleTargetDocument(): AttributeModelDocument {
  const tree = buildDemoDocument({ products: 5000, locations: 10, years: 2 });
  const cube = tree.cubes[0];
  const template = tree.measures[0];
  if (cube === undefined || template === undefined) {
    throw new Error('the demo model has no cube or measure');
  }
  // The demo has three measures; the scale target has five.
  for (let extra = tree.measures.length; extra < MEASURE_COUNT; extra += 1) {
    tree.measures.push({
      ...template,
      id: String(tree.nextId.measure),
      code: `EXTRA_${String(extra)}`,
      name: `Extra ${String(extra)}`,
      displayOrder: extra,
    });
    tree.nextId.measure += 1;
  }
  // The import reads the attribute format: the tree model's leaves become main items.
  return convertToAttributes(tree).document;
}

async function writeValuesFile(path: string, document: AttributeModelDocument): Promise<number> {
  const standard = (code: string): StandardAttributeDimension =>
    document.dimensions.find(
      (dimension): dimension is StandardAttributeDimension =>
        dimension.kind === 'standard' && dimension.code === code,
    ) as StandardAttributeDimension;
  const time = document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  ) as TimeAttributeDimension;
  const weeks = time.members.codes.filter((_, row) => time.members.levels[row] === 'week');
  const productCodes = standard('PRODUCT').mainItems.codes;
  const locationCodes = standard('LOCATION').mainItems.codes;
  const measures = document.measures.map((measure) => measure.code);
  const stream = createWriteStream(path);
  stream.write(`scenario_code,measure_code,PRODUCT,LOCATION,${weeks.join(',')}\n`);
  let seed = 20_260_101;
  const next = (): number => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return seed;
  };
  let lines = 0;
  let chunk = '';
  for (const product of productCodes) {
    for (const location of locationCodes) {
      for (const measure of measures) {
        const cells: string[] = [];
        for (let week = 0; week < weeks.length; week += 1) {
          // Mostly whole numbers with a few decimals, and a few empty cells, as exports are.
          const value = next();
          cells.push(
            value % 97 === 0
              ? ''
              : value % 5 === 0
                ? ((value % 100_000) / 100).toFixed(2)
                : String(value % 1000),
          );
        }
        chunk += `BASE,${measure},${product},${location},${cells.join(',')}\n`;
        lines += 1;
      }
    }
    if (chunk.length > 4_000_000) {
      if (!stream.write(chunk)) {
        await once(stream, 'drain');
      }
      chunk = '';
    }
  }
  stream.end(chunk);
  await once(stream, 'finish');
  return lines;
}

describe.skipIf(!enabled)('value import at the scale target', () => {
  it('imports one whole scenario inside the Lambda limits', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'demandpro-import-bench-'));
    try {
      const document = scaleTargetDocument();
      const harness = await importHarness(document, { spillDirectory: directory });
      const path = join(directory, 'values.csv');
      const lines = await writeValuesFile(path, document);
      const bytes = (await stat(path)).size;
      const source = diskValuesSource('values.csv', path, bytes);
      console.info(
        `scale target file: ${String(lines)} lines, ${(bytes / 1_048_576).toFixed(0)} MiB, ${String(document.cubes[0]?.intersections.ids.length)} intersections`,
      );

      // Pass 1 on its own: validate every line against the model document and locate the scenario.
      const scanStarted = performance.now();
      const scanned = await scanValuesFile(
        attributeValuesTarget(document, 'DEMAND'),
        source,
        new IssueLog(200),
        {
          spillDirectory: directory,
        },
      );
      const pass1 = performance.now() - scanStarted;
      expect(scanned.plan?.scenarios).toHaveLength(1);
      expect(scanned.plan?.scenarios[0]?.ranges).toHaveLength(1);
      await scanned.plan?.dispose();

      // The whole import: pass 1, pass 2, the merge, the encode and the commit of one base.
      let peak = 0;
      const sampler = setInterval(() => {
        peak = Math.max(peak, process.memoryUsage().rss);
      }, 100);
      const started = performance.now();
      const report = await harness.pipeline.importValues('DEMAND', source, {
        jobId: nextJobId(),
        limit: 'lambda',
      });
      const total = performance.now() - started;
      clearInterval(sampler);
      peak = Math.max(peak, process.memoryUsage().rss);

      expect(report.issues).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.stats['rows']).toBe(lines);
      expect(report.scenarioOutcomes?.map((outcome) => outcome.status)).toEqual(['committed']);
      const estimate = (total / 1000) * LAMBDA_SLOWDOWN;
      console.info(
        [
          `pass 1 ${(pass1 / 1000).toFixed(1)} s (${Math.round(lines / (pass1 / 1000))} lines/s)`,
          `whole import ${(total / 1000).toFixed(1)} s`,
          `estimated on Lambda ${estimate.toFixed(0)} s of ${String(LAMBDA_BUDGET_SECONDS)} s`,
          `peak RSS ${(peak / 1_048_576).toFixed(0)} MiB of ${String(LAMBDA_MEMORY_BYTES / 1_048_576)} MiB`,
          `cells ${String(report.stats['cellsInFile'])}`,
        ].join('; '),
      );
      expect(estimate).toBeLessThan(LAMBDA_BUDGET_SECONDS);
      expect(peak).toBeLessThan(LAMBDA_MEMORY_BYTES);

      // The same file again writes nothing: every cell equals the stored one.
      const repeated = await harness.pipeline.importValues('DEMAND', source, {
        jobId: nextJobId(),
      });
      expect(repeated.scenarioOutcomes?.map((outcome) => outcome.status)).toEqual(['unchanged']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
