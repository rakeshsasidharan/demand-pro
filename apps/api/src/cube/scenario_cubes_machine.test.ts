import { describe, expect, it } from 'vitest';
import { encodeDocument } from '../model_document/document';
import { buildDemoDocument, clone } from '../model_document/test_support';
import { decodeDelta, encodeDelta, DeltaFormatError } from './cell_delta';
import { BaseFormatError, ScenarioCubesMachine } from './scenario_cubes_machine';

async function demo() {
  const document = buildDemoDocument();
  return { document, bytes: await encodeDocument(document) };
}

describe('delta payloads', () => {
  it('round-trips cells, holds and audit rows, with null as NaN', () => {
    const delta = {
      source: 'paste' as const,
      cubes: [
        {
          cubeId: '1',
          cells: [
            { measureId: '2', row: 3, week: 4, value: 1.5 },
            { measureId: '3', row: 0, week: 0, value: null },
          ],
          holds: [
            { measureId: '2', row: 1, week: 2, held: true },
            { measureId: '2', row: 1, week: 3, held: false },
          ],
        },
        { cubeId: '9', cells: [], holds: [] },
      ],
      audit: [
        {
          measureId: '2',
          scope: { product: '7' },
          oldAggregate: null,
          newAggregate: 3,
          method: 'set',
          factor: null,
          leafCount: 1,
          heldCount: 0,
          reasonCode: null,
          note: 'x',
        },
      ],
      effects: [{ measureId: '2', intersectionId: 'i7', delta: 1 }],
    };
    expect(decodeDelta(encodeDelta(delta))).toEqual(delta);
  });

  it('refuses bytes that are not a delta', () => {
    expect(() => decodeDelta(new Uint8Array([1, 2, 3]))).toThrow(DeltaFormatError);
  });
});

describe('the scenario cubes machine', () => {
  it('starts empty on a model and applies a delta to its cubes', async () => {
    const { document, bytes } = await demo();
    const machine = new ScenarioCubesMachine();
    const state = machine.empty(bytes);
    const cube = state.cubes.get(document.cubes[0]?.id as string);
    expect(cube?.structure.rowCount).toBe(48);
    const forecast = document.measures[1]?.id as string;
    machine.apply(
      state,
      encodeDelta({
        source: 'ui',
        cubes: [
          {
            cubeId: document.cubes[0]?.id as string,
            cells: [{ measureId: forecast, row: 0, week: 0, value: 7 }],
            holds: [{ measureId: forecast, row: 1, week: 1, held: true }],
          },
        ],
        audit: [],
        effects: [],
      }),
    );
    expect(cube?.cube.baseValue(forecast, 0, 0)).toBe(7);
    expect(cube?.cube.isHeld(forecast, 1, 1)).toBe(true);
  });

  it('round-trips a base with values and holds, and needs no model to read it', async () => {
    const { document, bytes } = await demo();
    const machine = new ScenarioCubesMachine();
    const state = machine.empty(bytes);
    const cubeId = document.cubes[0]?.id as string;
    const forecast = document.measures[1]?.id as string;
    machine.apply(
      state,
      encodeDelta({
        source: 'ui',
        cubes: [
          {
            cubeId,
            cells: [{ measureId: forecast, row: 5, week: 6, value: 11 }],
            holds: [{ measureId: forecast, row: 2, week: 3, held: true }],
          },
        ],
        audit: [],
        effects: [],
      }),
    );
    const decoded = new ScenarioCubesMachine().decode(machine.encode(state));
    const cube = decoded.cubes.get(cubeId);
    expect(cube?.cube.baseValue(forecast, 5, 6)).toBe(11);
    expect(cube?.cube.baseValue(forecast, 0, 0)).toBeNull();
    expect(cube?.cube.isHeld(forecast, 2, 3)).toBe(true);
    expect(cube?.cube.heldLeafCount(forecast)).toBe(1);
    expect(decoded.model.document.modelVersion).toBe(1);
  });

  it('refuses a base that is not one', () => {
    expect(() => new ScenarioCubesMachine().decode(new Uint8Array(32))).toThrow(BaseFormatError);
  });

  it('rebases values and holds onto a model with a new measure', async () => {
    const { document, bytes } = await demo();
    const machine = new ScenarioCubesMachine();
    const state = machine.empty(bytes);
    const cubeId = document.cubes[0]?.id as string;
    const forecast = document.measures[1]?.id as string;
    machine.apply(
      state,
      encodeDelta({
        source: 'ui',
        cubes: [
          {
            cubeId,
            cells: [{ measureId: forecast, row: 4, week: 9, value: 21 }],
            holds: [{ measureId: forecast, row: 4, week: 9, held: true }],
          },
        ],
        audit: [],
        effects: [],
      }),
    );
    const next = clone(document);
    next.modelVersion = 2;
    next.nextId.measure += 1;
    next.measures.push({
      ...clone(next.measures[0]!),
      id: String(next.nextId.measure - 1),
      code: 'EXTRA',
      name: 'Extra',
      displayOrder: 9,
    });
    const rebased = machine.rebase(state, await encodeDocument(next));
    const cube = rebased.cubes.get(cubeId);
    expect(rebased.model.document.modelVersion).toBe(2);
    expect(cube?.measures).toHaveLength(4);
    expect(cube?.cube.baseValue(forecast, 4, 9)).toBe(21);
    expect(cube?.cube.isHeld(forecast, 4, 9)).toBe(true);
    expect(cube?.cube.baseValue(String(next.nextId.measure - 1), 4, 9)).toBeNull();
  });

  it('shares one loaded model between states of the same document', async () => {
    const { bytes } = await demo();
    const machine = new ScenarioCubesMachine();
    expect(machine.loadModel(bytes)).toBe(machine.loadModel(new Uint8Array(bytes)));
  });
});
