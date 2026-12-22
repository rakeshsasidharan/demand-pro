import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeDocument, encodeDocument } from './document';
import { indexModel } from './loaded_model';
import { buildDemoDocument } from './test_support';
import { validateDocument } from './validate_document';

/**
 * Design §13.1 and §14.1 at the scale target (5,000 products × 10 locations = 50k intersections):
 * the document loads (gunzip, parse, indexes) in under 50 ms and a full validation pass stays
 * within the budget of the hold in §13.4. Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';

describe.skipIf(!enabled)('model document at the scale target', () => {
  const document = buildDemoDocument({ products: 5000, locations: 10, years: 2 });

  it('has the expected size', async () => {
    expect(document.cubes[0]?.intersections.ids.length).toBe(50_000);
    const stored = await encodeDocument(document);
    expect(stored.byteLength).toBeLessThan(400_000);
    expect(gunzipSync(stored).byteLength).toBeLessThan(1_500_000);
  });

  it('loads in under 50 ms', async () => {
    const stored = await encodeDocument(document);
    const times: number[] = [];
    for (let run = 0; run < 7; run += 1) {
      const started = performance.now();
      indexModel(await decodeDocument('model document', stored));
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length / 2)]).toBeLessThan(50);
  });

  it('validates a whole document within 200 ms', () => {
    const times: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      validateDocument(document);
      times.push(performance.now() - started);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length / 2)]).toBeLessThan(200);
  });
});
