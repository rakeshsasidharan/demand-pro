import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { attributeDocumentFromStored, encodeAttributeDocument } from './attribute_document';
import { convertToAttributes } from './convert_attributes';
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

/**
 * Tech spec §4.3: the attribute format at the same scale targets. Main items carry one
 * value-index column per attribute, so 50k main items with 10 attributes add about 2 MB raw.
 * The sizes and times are written into `design/benchmark-report.md`.
 */
describe.skipIf(!enabled)('attribute model document sizes and load times', () => {
  function attributeDocument(items: number, attributes: number, valuesPerAttribute: number) {
    const tree = buildDemoDocument({ products: 1, locations: 1, years: 2 });
    const converted = convertToAttributes(tree).document;
    const time = converted.dimensions.find((d) => d.kind === 'time');
    const ids = Array.from({ length: items }, (_, at) => String(100_000 + at));
    const list = Array.from({ length: attributes }, (_, a) => ({
      id: String(10_000 + a),
      code: `ATTR-${String(a)}`,
      name: `Attribute ${String(a)}`,
      values: {
        ids: Array.from({ length: valuesPerAttribute + 1 }, (_, v) =>
          String(1_000_000 + a * 10_000 + v),
        ),
        codes: [...Array.from({ length: valuesPerAttribute }, (_, v) => `V${String(v)}`), '-'],
        descriptions: [
          ...Array.from({ length: valuesPerAttribute }, (_, v) => `Value ${String(v)}`),
          '-',
        ],
        sortOrders: Array.from({ length: valuesPerAttribute + 1 }, (_, v) => v),
      },
    }));
    const standard = {
      id: '1',
      code: 'PRODUCT',
      name: 'Product',
      kind: 'standard' as const,
      mainItem: { attributeId: '9999', name: 'Product' },
      attributes: list,
      mainItems: {
        ids,
        codes: ids.map((id) => `P${id}`),
        names: ids.map((id) => `Product ${id} with a varied name ${String(Number(id) * 7919)}`),
        sortOrders: ids.map((_, at) => at),
        valueIndex: Object.fromEntries(
          list.map((attribute, a) => [
            attribute.id,
            Int32Array.from(ids, (_, at) => (at * (a + 3)) % valuesPerAttribute),
          ]),
        ),
      },
    };
    return {
      ...converted,
      nextId: { ...converted.nextId, attribute: 20_000, value: 2_000_000, member: 1_000_000 },
      dimensions: [standard, ...(time === undefined ? [] : [time])],
      cubes: [],
      measures: [],
      worksheets: [],
      legacyScopes: [],
    };
  }

  for (const [items, attributes] of [
    [5000, 10],
    [30_000, 10],
    [50_000, 10],
  ] as const) {
    it(`${String(items)} main items × ${String(attributes)} attributes: size and load`, async () => {
      const document = attributeDocument(items, attributes, 50);
      const stored = await encodeAttributeDocument(document);
      const times: number[] = [];
      for (let run = 0; run < 7; run += 1) {
        const started = performance.now();
        const raw = JSON.parse(gunzipSync(stored).toString('utf8')) as unknown;
        attributeDocumentFromStored(raw);
        times.push(performance.now() - started);
      }
      times.sort((a, b) => a - b);
      const median = times[Math.floor(times.length / 2)] as number;
      console.log(
        `attribute document ${String(items)} × ${String(attributes)}: ${String(Math.round(stored.byteLength / 1024))} KB gzip, ` +
          `${String(Math.round(gunzipSync(stored).byteLength / 1024))} KB raw, load ${median.toFixed(1)} ms`,
      );
      // The tree-format budgets of §4.3 still hold: a document loads within 50 ms at the
      // scale target and well under a second at the ceiling.
      expect(median).toBeLessThan(items <= 5000 ? 50 : 500);
    });
  }
});
