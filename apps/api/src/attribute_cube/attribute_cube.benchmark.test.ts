import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { MeasureDefinition } from '@demandpro/domain';
import type { StandardAttributeDimension } from '../model_document/attribute_document';
import { convertToAttributes } from '../model_document/convert_attributes';
import { buildDemoDocument } from '../model_document/test_support';
import { AttributeScenarioCube } from './attribute_cube';
import { spreadAttributeEdit } from './spread';
import { AttributeCubeStructure } from './structure';
import { cubeFrom, prng } from './test_support';

/**
 * Tech spec §12 on the attribute cube at the scale target (50,000 intersections, 2 years of
 * weeks) with 10 row attributes: `cells/query` stays under 50 ms (cached) and 150 ms (cold) at
 * the 95th percentile and a spread of about 500k leaf cells under 2 s. Run with `pnpm test:bench`.
 */
const enabled = process.env['DEMANDPRO_BENCH'] === '1';

function p95(times: number[]): number {
  return [...times].sort((a, b) => a - b)[Math.floor(times.length * 0.95)] as number;
}

describe.skipIf(!enabled)('attribute cube at the scale target', () => {
  const document = convertToAttributes(
    buildDemoDocument({ products: 5000, locations: 10, years: 2 }),
  ).document;
  const product = document.dimensions.find(
    (d) => d.kind === 'standard' && d.code === 'PRODUCT',
  ) as StandardAttributeDimension;
  // Seven synthetic attributes on top of the three of the demo: 10 attributes on Product.
  const random = prng(5);
  for (let n = 0; n < 7; n += 1) {
    const id = `x${String(n)}`;
    const valueCount = 5 + n * 3;
    product.attributes.push({
      id,
      code: `EXTRA-${String(n)}`,
      name: `Extra ${String(n)}`,
      values: {
        ids: Array.from({ length: valueCount + 1 }, (_, v) => `x${String(n)}v${String(v)}`),
        codes: [...Array.from({ length: valueCount }, (_, v) => `V${String(v)}`), '-'],
        descriptions: [...Array.from({ length: valueCount }, (_, v) => `Value ${String(v)}`), '-'],
        sortOrders: Array.from({ length: valueCount + 1 }, (_, v) => v),
      },
    });
    product.mainItems.valueIndex[id] = Int32Array.from(product.mainItems.ids, () =>
      Math.floor(random() * valueCount),
    );
  }
  const fixture = cubeFrom(document, { seed: 9, fill: 0.9 });
  const { structure, cube } = fixture;
  const periods = [...structure.periodWeeks.entries()].filter(
    ([, [lo, hi]]) => hi - lo <= 26 && hi > lo,
  );

  it('has 50k intersections and 10 attributes on a dimension', () => {
    expect(structure.rowCount).toBe(50_000);
    expect(product.attributes).toHaveLength(10);
  });

  it('answers a viewport of 40 rows × 26 weeks under 50 ms p95 when the scopes are cached', () => {
    const attribute = product.attributes[3]!;
    const rows = attribute.values.ids
      .slice(0, 10)
      .map((valueId) => [{ attributeId: attribute.id, valueId }]);
    const weeks = [...structure.periodWeeks.entries()].find(([, [lo, hi]]) => hi - lo >= 26)![1];
    const run = (): number => {
      const started = performance.now();
      for (let row = 0; row < 40; row += 1) {
        const scope = cube.resolveScope(rows[row % rows.length]!);
        for (const measureId of ['units', 'price']) {
          const vector = cube.weeklyVector(measureId, scope);
          expect(vector.length).toBe(structure.weekCount);
        }
        cube.cellOverWeeks('units', scope, weeks[0], weeks[1]);
      }
      return performance.now() - started;
    };
    run();
    const times = Array.from({ length: 60 }, run);
    console.log(`attribute cube cached viewport p95 ${p95(times).toFixed(2)} ms`);
    expect(p95(times)).toBeLessThan(50);
  });

  it('answers a cold viewport of 40 distinct paths under 150 ms p95', () => {
    const random2 = prng(77);
    const times: number[] = [];
    for (let run = 0; run < 40; run += 1) {
      const fresh = new AttributeScenarioCube(structure, fixture.measures, fixture.values);
      const started = performance.now();
      for (let row = 0; row < 40; row += 1) {
        const attribute = product.attributes[Math.floor(random2() * 10)]!;
        const other = product.attributes[Math.floor(random2() * 10)]!;
        const path =
          attribute.id === other.id
            ? [
                {
                  attributeId: attribute.id,
                  valueId:
                    attribute.values.ids[
                      Math.floor(random2() * Math.min(5, attribute.values.ids.length))
                    ]!,
                },
              ]
            : [
                {
                  attributeId: attribute.id,
                  valueId:
                    attribute.values.ids[
                      Math.floor(random2() * Math.min(5, attribute.values.ids.length))
                    ]!,
                },
                {
                  attributeId: other.id,
                  valueId:
                    other.values.ids[Math.floor(random2() * Math.min(5, other.values.ids.length))]!,
                },
              ];
        const scope = fresh.resolveScope(path);
        fresh.weeklyVector('units', scope);
      }
      times.push(performance.now() - started);
    }
    console.log(`attribute cube cold viewport p95 ${p95(times).toFixed(2)} ms`);
    expect(p95(times)).toBeLessThan(150);
  });

  it('spreads an edit of about 500k leaf cells in under 2 s p95', () => {
    const [period, [periodLo, periodHi]] = periods.find(([, [lo, hi]]) => hi - lo >= 12)!;
    const periodWeeks = periodHi - periodLo;
    // The whole cube for one quarter: 50,000 rows × 13 weeks = 650k leaf cells.
    const best = { cells: cube.structure.rowCount * periodWeeks };
    const measure = {
      ...(document.measures[0] as unknown as MeasureDefinition),
      id: 'units',
      editable: true,
      aggregation: { default: 'sum' as const },
    };
    const times: number[] = [];
    for (let run = 0; run < 8; run += 1) {
      const started = performance.now();
      const result = spreadAttributeEdit(cube, {
        measure,
        path: [],
        periodId: period,
        target: 1_000_000 + run,
      });
      times.push(performance.now() - started);
      expect(result.ok).toBe(true);
    }
    console.log(
      `attribute cube spread of ${String(best.cells)} leaf cells p95 ${p95(times).toFixed(0)} ms`,
    );
    expect(p95(times)).toBeLessThan(2000);
  });

  it('builds the structure and postings of 50k intersections × 10 attributes quickly', () => {
    const started = performance.now();
    new AttributeCubeStructure(document, fixture.cubeId);
    const elapsed = performance.now() - started;
    console.log(`attribute cube structure build ${elapsed.toFixed(0)} ms`);
    expect(elapsed).toBeLessThan(2000);
  });
});
