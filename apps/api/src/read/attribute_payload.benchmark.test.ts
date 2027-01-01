import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { recordResult } from '@demandpro/bench';
import { describe, expect, it } from 'vitest';
import { scaleDocument } from '../attribute_cube/test_support';
import { mainItemsPayload } from '../model_document/attribute_members_payload';
import { AttributeReadService } from '../model_document/attribute_read_service';

/**
 * Tech spec §8.2 and §12: the metadata a worksheet loads (the model, the main items of each
 * dimension with their attribute value columns, and the cube's intersections) stays within 2 MB
 * compressed for the 50k fixture, with 10 attributes on Product. Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';
const BUDGET_BYTES = 2 * 1024 * 1024;

/** 5,000 main items × 10 locations, and the other way round: 50,000 main items at one location. */
const SHAPES = [
  { products: 5000, locations: 10 },
  { products: 50_000, locations: 1 },
] as const;

describe.skipIf(!enabled)('metadata payload at the scale target', () => {
  const measured: { gzip: number; brotli: number; note: string }[] = [];

  it.each(SHAPES)(
    'keeps $products products × $locations locations within 2 MB compressed',
    ({ products, locations }) => {
      const { document, product, location } = scaleDocument(undefined, 5, { products, locations });
      const reads = new AttributeReadService();
      const cube = document.cubes[0];
      if (cube === undefined) {
        throw new Error('the demo model has no cube');
      }
      const intersections = reads.getIntersections(document, cube.id);
      expect(intersections.intersections.count).toBe(50_000);
      const body = Buffer.from(
        JSON.stringify({
          model: reads.getModel(document),
          members: [mainItemsPayload(product), mainItemsPayload(location)],
          intersections,
        }),
      );
      const gzip = gzipSync(body).length;
      const brotli = brotliCompressSync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
      }).length;
      console.info(
        `metadata payload of ${String(products)} × ${String(locations)}: ${String(Math.round(body.length / 1024))} KiB raw, ${String(Math.round(gzip / 1024))} KiB gzip, ${String(Math.round(brotli / 1024))} KiB brotli`,
      );
      measured.push({
        gzip,
        brotli,
        note: `50000 intersections as ${String(products)} products × ${String(locations)} locations, 10 attributes on Product, gzip ${String(Math.round(gzip / 1024))} KiB, brotli ${String(Math.round(brotli / 1024))} KiB`,
      });
      expect(gzip).toBeLessThanOrEqual(BUDGET_BYTES);
      expect(brotli).toBeLessThanOrEqual(BUDGET_BYTES);
    },
  );

  it('records the larger of the two', () => {
    const worst = measured.reduce((a, b) =>
      Math.min(a.gzip, a.brotli) >= Math.min(b.gzip, b.brotli) ? a : b,
    );
    recordResult('metadata_payload', Math.min(worst.gzip, worst.brotli), worst.note);
    expect(measured).toHaveLength(SHAPES.length);
  });
});
