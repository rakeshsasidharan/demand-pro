import { encodeMembers } from '@demandpro/domain';
import { buildDimensionIndex, type DimensionIndex } from '@demandpro/hierarchy';
import type { Scheduler } from './attribute_worksheet_controller';

type Spec = ReadonlyArray<readonly [id: string, parent: string | undefined, name: string]>;

/** A time tree from `[id, parent, name]` rows, in sort order. */
export function timeTree(spec: Spec): DimensionIndex {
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

/** All → 2025 → Q1 (W1, W2), Q2 (W3, W4). */
export const TIME = timeTree([
  ['all', undefined, 'All'],
  ['y25', 'all', '2025'],
  ['q1', 'y25', 'Q1'],
  ['w1', 'q1', 'W1'],
  ['w2', 'q1', 'W2'],
  ['q2', 'y25', 'Q2'],
  ['w3', 'q2', 'W3'],
  ['w4', 'q2', 'W4'],
]);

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
