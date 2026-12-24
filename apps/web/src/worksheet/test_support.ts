import type { Worksheet } from '@demandpro/domain';
import { encodeMembers } from '@demandpro/domain';
import {
  buildDimensionIndex,
  type CubeIntersections,
  type DimensionIndex,
  type ProjectionMeasure,
} from '@demandpro/hierarchy';
import { createInteractionStore } from './interaction_store';
import { createMemoryStorage, type ViewStateStorage } from './storage';
import { defaultViewState } from './view_state';
import { WorksheetController, type Scheduler } from './worksheet_controller';
import { createWorksheetStore } from './worksheet_store';

type Spec = ReadonlyArray<readonly [id: string, parent: string | undefined, name: string]>;

function tree(spec: Spec): DimensionIndex {
  const parents = new Set(spec.map(([, parent]) => parent));
  const depth = new Map<string, number>();
  for (const [id, parent] of spec) {
    depth.set(id, parent === undefined ? 0 : (depth.get(parent) ?? 0) + 1);
  }
  return buildDimensionIndex(
    encodeMembers(
      spec.map(([id, parentId, name], order) => ({
        id,
        code: id.toUpperCase(),
        name,
        parentId,
        levelIndex: depth.get(id) ?? 0,
        sortOrder: order,
        isLeaf: !parents.has(id),
      })),
    ),
  );
}

export const PRODUCT = tree([
  ['all', undefined, 'All products'],
  ['laptops', 'all', 'Laptops'],
  ['a', 'laptops', 'Laptop A'],
  ['b', 'laptops', 'Laptop B'],
  ['desktops', 'all', 'Desktops'],
  ['c', 'desktops', 'Desktop C'],
]);

export const LOCATION = tree([
  ['all', undefined, 'All locations'],
  ['east', 'all', 'East'],
  ['x', 'east', 'Site X'],
  ['y', 'east', 'Site Y'],
  ['west', 'all', 'West'],
  ['z', 'west', 'Site Z'],
]);

/** All → 2025 → Q1 (W1, W2), Q2 (W3, W4). */
export const TIME = tree([
  ['all', undefined, 'All'],
  ['y25', 'all', '2025'],
  ['q1', 'y25', 'Q1'],
  ['w1', 'q1', 'W1'],
  ['w2', 'q1', 'W2'],
  ['q2', 'y25', 'Q2'],
  ['w3', 'q2', 'W3'],
  ['w4', 'q2', 'W4'],
]);

export const WORKSHEET: Worksheet = {
  id: '7',
  name: 'Demand',
  rowDimensionIds: ['product', 'location'],
  slicerDimensionIds: [],
  measureIds: ['units'],
  horizon: { startPeriodId: 'w1', endPeriodId: 'w4' },
  defaultView: { rowDepths: { product: 1, location: 1 }, timeDepth: 1 },
  hideNonDimensionedMeasures: false,
};

export const MEASURES: ProjectionMeasure[] = [
  { id: 'units', displayOrder: 0, dimensionIds: ['product', 'location'] },
];

/** The nine product × location leaf combinations except laptop B at site Z. */
export function cubes(): CubeIntersections[] {
  const positions: number[] = [];
  for (const product of [0, 1, 2]) {
    for (const location of [0, 1, 2]) {
      if (product === 1 && location === 2) continue;
      positions.push(product, location);
    }
  }
  return [
    {
      cubeId: 'demand',
      dimensionIds: ['product', 'location'],
      positions: new Int32Array(positions),
    },
  ];
}

export class FakeScheduler implements Scheduler {
  private nextHandle = 1;
  private readonly tasks = new Map<number, { at: number; callback: () => void }>();
  private now = 0;

  setTimeout(callback: () => void, ms: number): unknown {
    const handle = this.nextHandle++;
    this.tasks.set(handle, { at: this.now + ms, callback });
    return handle;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  get pending(): number {
    return this.tasks.size;
  }

  advance(ms: number): void {
    this.now += ms;
    for (const [handle, task] of [...this.tasks]) {
      if (task.at <= this.now) {
        this.tasks.delete(handle);
        task.callback();
      }
    }
  }
}

export function setup(
  storage: ViewStateStorage | undefined = createMemoryStorage(),
  worksheet: Worksheet = WORKSHEET,
) {
  const dimensions = new Map([
    ['product', PRODUCT],
    ['location', LOCATION],
  ]);
  const store = createWorksheetStore({
    worksheetId: worksheet.id,
    defaults: defaultViewState(worksheet.defaultView, 1),
    storage,
  });
  const scheduler = new FakeScheduler();
  const interaction = createInteractionStore();
  const controller = new WorksheetController({
    worksheet,
    store,
    interaction,
    dimensions,
    timeIndex: TIME,
    cubes: cubes(),
    measures: MEASURES,
    scheduler,
  });
  return { store, controller, scheduler, storage, dimensions, interaction };
}

/** Product on the rows and Location as a slicer. */
export function setupSlicerSheet() {
  return setup(createMemoryStorage(), {
    ...WORKSHEET,
    id: '8',
    rowDimensionIds: ['product'],
    slicerDimensionIds: ['location'],
    defaultView: { rowDepths: { product: 1 }, timeDepth: 1 },
  });
}
