import { performance } from 'node:perf_hooks';
import { recordResult } from '@demandpro/bench';
import { describe, expect, it, vi } from 'vitest';
import { buildDemoDocument } from '../model_document/test_support';
import {
  editOf,
  leavesOf,
  replicaHarness,
  rootOf,
  weeksOf,
  type ReplicaHarness,
} from './replica_test_support';

/**
 * Tech spec §7.2, §12 on the replica path: a leaf edit round trip takes 300 ms or less (p95) and
 * a spread over 500k leaf cells takes 2 s or less (p95). The model has 6,000 intersections and
 * two years of weeks, so "All × All × the whole horizon" touches more than 600k leaf cells.
 * Run with `pnpm test:bench`; the stores are in memory, so the figures leave out the network
 * round trips of DynamoDB and S3 that design §15.1 measured separately.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const LEAF_EDIT_P95_BUDGET_MS = 300;
const SPREAD_500K_P95_BUDGET_MS = 2000;

vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

async function timed<T>(work: () => Promise<T>): Promise<number> {
  const started = performance.now();
  await work();
  return performance.now() - started;
}

describe.skipIf(!enabled)('cell edit benchmark on the scenario replica', () => {
  const setup = async (): Promise<ReplicaHarness> =>
    replicaHarness(buildDemoDocument({ products: 300, locations: 20, years: 2 }));

  it('edits a leaf cell within the budget (p95)', async () => {
    const harness = await setup();
    const { edits } = harness.instance();
    const product = leavesOf(harness.document, 'PRODUCT');
    const location = leavesOf(harness.document, 'LOCATION');
    const weeks = weeksOf(harness.document);
    const samples: number[] = [];
    let expected: number | null = null;
    for (let i = 0; i < 40; i += 1) {
      const value = 100 + i;
      const request = editOf(harness, {
        product: product[0] as string,
        location: location[0] as string,
        period: weeks[0] as string,
        value,
        expected,
      });
      samples.push(await timed(() => edits.edit(request)));
      expected = value;
    }
    const result = p95(samples);
    console.info(`replica leaf edit p95 ${result.toFixed(1)} ms over ${samples.length} edits`);
    recordResult('leaf_edit_p95', result, `${samples.length} edits on the memory stores`);
    expect(result).toBeLessThanOrEqual(LEAF_EDIT_P95_BUDGET_MS);
  });

  it('spreads an edit over more than 500k leaf cells within the budget (p95)', async () => {
    const harness = await setup();
    const { edits } = harness.instance();
    const all = rootOf(harness.document, 'PRODUCT');
    const everywhere = rootOf(harness.document, 'LOCATION');
    const time = harness.document.dimensions.find((d) => d.kind === 'time');
    const root = time?.members.ids[time.members.parentIds.findIndex((id) => id === null)] as string;
    const samples: number[] = [];
    let expected: number | null = null;
    for (let i = 0; i < 5; i += 1) {
      const value = 5_000_000 + i * 1000;
      const request = editOf(harness, {
        product: all,
        location: everywhere,
        period: root,
        value,
        expected,
      });
      samples.push(await timed(() => edits.edit(request)));
      expected = value;
    }
    const result = p95(samples);
    console.info(
      `replica 500k spread p95 ${result.toFixed(0)} ms: ${samples.map((s) => s.toFixed(0)).join(', ')} ms`,
    );
    recordResult('spread_500k_p95', result, `${samples.length} edits on the memory stores`);
    expect(result).toBeLessThanOrEqual(SPREAD_500K_P95_BUDGET_MS);
  });
});
