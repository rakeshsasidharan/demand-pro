import type { AttributeCellQueryResult, PathStep } from '@demandpro/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { attributeStructureOf } from './attribute_cube/attribute_state';
import { attributeHarness, step, type AttributeHarness } from './cells/attribute_test_support';
import { LocalAuditProjection } from './local_projection';
import type { StandardAttributeDimension } from './model_document/attribute_document';
import { convertToAttributes } from './model_document/convert_attributes';
import { buildDemoDocument } from './model_document/test_support';

const document = convertToAttributes(buildDemoDocument()).document;
const product = document.dimensions.find(
  (dimension): dimension is StandardAttributeDimension =>
    dimension.kind === 'standard' && dimension.code === 'PRODUCT',
) as StandardAttributeDimension;
const worksheetId = document.worksheets[0]?.id as string;
const forecastId = document.measures.find((measure) => measure.code === 'FORECAST')?.id as string;
const cube = document.cubes[0];
const week = attributeStructureOf(document, cube?.id as string).weekIds[0] as string;

let harness: AttributeHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function edit(h: AttributeHarness, path: PathStep[], value: number): Promise<void> {
  const read = await h.app.inject({
    method: 'POST',
    url: '/api/cells/query',
    payload: {
      scenarioId: h.scenarioId,
      worksheetId,
      rows: [{ path }],
      measureIds: [forecastId],
      periodIds: [week],
    },
  });
  const expected = (read.json() as AttributeCellQueryResult).values[0]?.[0]?.[0] ?? null;
  const response = await h.app.inject({
    method: 'PATCH',
    url: '/api/cells',
    payload: {
      scenarioId: h.scenarioId,
      worksheetId,
      edits: [
        {
          path,
          measureId: forecastId,
          periodId: week,
          value,
          expectedValue: expected,
          reasonCode: 'TEST',
        },
      ],
    },
  });
  expect(response.statusCode).toBe(200);
}

function projection(h: AttributeHarness): LocalAuditProjection {
  return new LocalAuditProjection({
    log: h.log,
    blobs: h.blobs,
    audit: h.audit,
    documents: { current: () => Promise.resolve({ document: h.document }) },
  });
}

describe('LocalAuditProjection', () => {
  it('projects the edits made after it started, once', async () => {
    harness = await attributeHarness(document);
    const leaf = [step(product.mainItem.attributeId, product.mainItems.ids[0] as string)];
    await edit(harness, leaf, 100);
    const local = projection(harness);
    await local.start();
    // The edit made before it started is the seed's business, not the projection's.
    expect(await local.projectOnce()).toBe(0);

    await edit(harness, leaf, 150);
    await edit(harness, leaf, 175);
    expect(await local.projectOnce()).toBe(2);
    expect(await local.projectOnce()).toBe(0);
    const page = await harness.audit.queryAudit(harness.scenarioId, forecastId, { limit: 10 });
    expect(page.items).toHaveLength(2);
  });

  it('lets the history endpoint answer for edits it projected', async () => {
    harness = await attributeHarness(document);
    const local = projection(harness);
    await local.start();
    const leaf = [step(product.mainItem.attributeId, product.mainItems.ids[0] as string)];
    await edit(harness, leaf, 100);
    await local.projectOnce();
    const search = new URLSearchParams({
      scenarioId: harness.scenarioId,
      measureId: forecastId,
      periodId: week,
      path: JSON.stringify(leaf),
    });
    const response = await harness.app.inject({
      method: 'GET',
      url: `/api/cells/history?${search.toString()}`,
    });
    expect(response.statusCode).toBe(200);
    expect((response.json() as { entries: unknown[] }).entries).toHaveLength(1);
  });

  it('runs on a timer until it is stopped', async () => {
    harness = await attributeHarness(document);
    const local = new LocalAuditProjection({
      log: harness.log,
      blobs: harness.blobs,
      audit: harness.audit,
      documents: { current: () => Promise.resolve({ document: harness!.document }) },
      intervalMs: 10,
    });
    await local.start();
    await edit(
      harness,
      [step(product.mainItem.attributeId, product.mainItems.ids[0] as string)],
      90,
    );
    await expect
      .poll(
        async () =>
          (await harness!.audit.queryAudit(harness!.scenarioId, forecastId, { limit: 5 })).items
            .length,
      )
      .toBe(1);
    local.stop();
    local.stop();
  });

  it('reports a failed pass and tries again on the next one', async () => {
    harness = await attributeHarness(document);
    const errors: unknown[] = [];
    let healthy = true;
    const local = new LocalAuditProjection({
      log: harness.log,
      blobs: harness.blobs,
      audit: harness.audit,
      documents: {
        current: () =>
          healthy
            ? Promise.resolve({ document: harness!.document })
            : Promise.reject(new Error('head unreadable')),
      },
      intervalMs: 10,
      onError: (error) => errors.push(error),
    });
    await local.start();
    healthy = false;
    await expect.poll(() => errors.length).toBeGreaterThan(0);
    expect(errors[0]).toEqual(new Error('head unreadable'));
    healthy = true;
    await edit(
      harness,
      [step(product.mainItem.attributeId, product.mainItems.ids[0] as string)],
      90,
    );
    await expect
      .poll(
        async () =>
          (await harness!.audit.queryAudit(harness!.scenarioId, forecastId, { limit: 5 })).items
            .length,
      )
      .toBe(1);
    local.stop();
  });
});
