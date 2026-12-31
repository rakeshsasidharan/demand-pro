import type { AttributeCellEditRequest } from '@demandpro/domain';
import { afterEach, describe, expect, it } from 'vitest';
import { historyFixture } from '../attribute_history/test_support';
import { isAttributeState } from '../cube';
import { referencedBlobs } from '../event_log/blob_gc';
import { fingerprintOf } from '../event_log/dr_bundle';
import { AttributeCellEditService, AttributeCellQueryService } from './attribute_cell_services';
import {
  attributeModelContext,
  evaluateAttributeEdits,
  evaluateAttributeHolds,
} from './attribute_evaluation';
import { attributeHarness, step, type AttributeHarness } from './attribute_test_support';
import { CellRequestError } from './errors';
import { ReplicaCellQueryService } from './replica_cell_services';
import { activeReasons, queryOf, replicaHarness } from './replica_test_support';

let harness: AttributeHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function setup(): {
  f: ReturnType<typeof historyFixture>;
  forecastId: string;
  worksheetId: string;
} {
  const f = historyFixture();
  const forecastId = f.document.measures.find((measure) => measure.code === 'FORECAST')
    ?.id as string;
  f.document.worksheets = [
    {
      id: '901',
      name: 'By family',
      rows: [
        { dimensionId: f.product.id, attributeId: f.family.attributeId },
        { dimensionId: f.product.id, attributeId: f.vendor.attributeId },
      ],
      measureIds: [forecastId],
      horizon: { startPeriodId: f.yearId, endPeriodId: f.yearId },
      defaultView: { rowDepth: 1, timeDepth: 1 },
      hideNonDimensionedMeasures: false,
    },
  ];
  return { f, forecastId, worksheetId: '901' };
}

async function rejection(promise: Promise<unknown>): Promise<CellRequestError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(CellRequestError);
  return error as CellRequestError;
}

describe('the attribute cell services', () => {
  it('answers 409 model_changed for row paths on a tree model, and members on an attribute one', async () => {
    const tree = await replicaHarness();
    const { registry } = tree.instance();
    const onTree = await rejection(
      new AttributeCellQueryService(registry).query({
        scenarioId: tree.scenarioId,
        worksheetId: tree.worksheetId,
        rows: [{ path: [] }],
        measureIds: [tree.forecastId],
        periodIds: [],
      }),
    );
    expect(onTree).toMatchObject({ statusCode: 409, code: 'model_changed' });
    const onTreeEdit = await rejection(
      new AttributeCellEditService(registry, activeReasons).edit({
        scenarioId: tree.scenarioId,
        worksheetId: tree.worksheetId,
        edits: [
          { path: [], measureId: tree.forecastId, periodId: '1', value: 1, expectedValue: null },
        ],
      }),
    );
    expect(onTreeEdit).toMatchObject({ statusCode: 409, code: 'model_changed' });

    const { f, worksheetId } = setup();
    harness = await attributeHarness(f.document);
    const onAttribute = await rejection(
      new ReplicaCellQueryService(harness.registry).query({
        ...queryOf(tree, [], []),
        scenarioId: harness.scenarioId,
        worksheetId,
      }),
    );
    expect(onAttribute).toMatchObject({ statusCode: 409, code: 'model_changed' });
  });

  it('plans an edit batch and a hold without changing the state it reads', async () => {
    const { f, forecastId, worksheetId } = setup();
    harness = await attributeHarness(f.document);
    const altos = step(f.vendor.attributeId, f.vendor.altos);
    await harness.registry.read(harness.scenarioId, (view) => {
      const { state } = view;
      if (!isAttributeState(state)) {
        throw new Error('expected an attribute state');
      }
      const context = attributeModelContext(state.document);
      const loaded = state.cubes.get(f.structure.cubeId);
      const before = Float64Array.from(loaded?.cube.storedColumn(forecastId) ?? []);
      const request: AttributeCellEditRequest = {
        scenarioId: harness?.scenarioId as string,
        worksheetId,
        edits: [
          {
            path: [altos],
            measureId: forecastId,
            periodId: f.firstWeek,
            value: 40,
            expectedValue: null,
            reasonCode: 'R',
          },
          {
            path: [],
            measureId: forecastId,
            periodId: f.firstWeek,
            value: 80,
            expectedValue: 40,
            reasonCode: 'R',
          },
        ],
      };
      const evaluation = evaluateAttributeEdits(request, context, state, new Map([['R', true]]));
      expect(evaluation.applied.map((applied) => applied.resultingValue)).toEqual([40, 80]);
      expect(evaluation.audit).toHaveLength(2);
      expect(evaluation.summaries.every((summary) => summary !== null)).toBe(true);
      // The second edit overwrote the first one's cells: one net change per changed cell.
      expect(evaluation.changes.size).toBe(4);
      expect([...evaluation.changes.values()].every((change) => change.before === null)).toBe(true);
      expect(Array.from(loaded?.cube.storedColumn(forecastId) ?? [])).toEqual(Array.from(before));
      expect(loaded?.cube.cell(forecastId, [altos], f.firstWeek)).toBeNull();

      const holds = evaluateAttributeHolds(
        {
          scenarioId: request.scenarioId,
          worksheetId,
          held: true,
          cells: [{ path: [altos], measureId: forecastId, periodId: f.firstWeek }],
        },
        context,
        state,
      );
      expect(holds.changes.size).toBe(4);
      expect(loaded?.cube.heldCells().size).toBe(0);
    });
  });

  it('rejects a hold over more leaves than the cap', async () => {
    const { f, forecastId, worksheetId } = setup();
    harness = await attributeHarness(f.document, { maxLeafCells: 3 });
    await harness.registry.read(harness.scenarioId, (view) => {
      const { state } = view;
      if (!isAttributeState(state)) {
        throw new Error('expected an attribute state');
      }
      expect(() =>
        evaluateAttributeHolds(
          {
            scenarioId: harness?.scenarioId as string,
            worksheetId,
            held: true,
            cells: [
              {
                path: [step(f.vendor.attributeId, f.vendor.altos)],
                measureId: forecastId,
                periodId: f.firstWeek,
              },
            ],
          },
          attributeModelContext(state.document),
          state,
          { maxLeafCells: 3 },
        ),
      ).toThrow(/limit is 3/);
    });
  });

  it('lets garbage collection and the DR bundle read the scenarios of an attribute head model', async () => {
    const { f } = setup();
    harness = await attributeHarness(f.document, {
      values: new Map([[f.structure.cubeId, new Map()]]),
    });
    const head = await harness.log.modelHead();
    const referenced = await referencedBlobs(harness.log, harness.blobs);
    expect(referenced.has(head.modelKey as string)).toBe(true);
    expect([...referenced].some((key) => key.startsWith('bases/'))).toBe(true);
    const fingerprint = await fingerprintOf(harness.log, harness.blobs);
    expect(fingerprint.tails).toEqual(
      Object.fromEntries(f.document.scenarios.map((scenario) => [scenario.id, 1])),
    );
  });
});
