import type { BlobStore, LogStore, ModelSwitch } from './log_store';
import type { BasePointer, LogEntry, ModelHead } from './log_types';
import type { Planner, StateMachine } from './scenario_replica';
import { openBody } from './stored_format';
import { countEffects, ValueCounts, type CountEffect, type CountSource } from './value_counts';

/**
 * The state the protocol tests use: counters, plus the model epochs the state was rebased to.
 * A payload sets a counter and carries the value it expects to replace, so applying it on a
 * state that missed a commit throws: any lost update is caught where it happens.
 */
export interface CounterState {
  readonly cells: Map<string, number>;
  /**
   * The epoch of every rebase, in order. A rebase that received no model document is recorded
   * negated, so a test can tell that the document reached the state machine.
   */
  readonly epochs: number[];
}

interface CounterOp {
  readonly cell: string;
  readonly expect: number;
  readonly set: number;
  /** Filler that pushes a payload past the inline limit, so it goes to a blob. */
  readonly pad?: string;
}

export class LostUpdateError extends Error {
  public constructor(cell: string, expected: number, actual: number) {
    super(`lost update on ${cell}: the commit expected ${expected} but the state holds ${actual}`);
    this.name = 'LostUpdateError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeJson(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

function decodeJson<T>(body: Uint8Array): T {
  return JSON.parse(decoder.decode(body)) as T;
}

/** A stand-in model document: just the version it belongs to. */
export function modelDocument(version: number): Uint8Array {
  return encodeJson({ version });
}

/** Thrown when a rebase receives the model document of another epoch: broken plumbing. */
export class WrongModelError extends Error {
  public constructor(expected: number, actual: unknown) {
    super(`rebase to model ${expected} received the document of ${String(actual)}`);
    this.name = 'WrongModelError';
  }
}

export const counterMachine: StateMachine<CounterState> = {
  empty: () => ({ cells: new Map(), epochs: [] }),
  decode: (body) => {
    const raw = decodeJson<{ cells: [string, number][]; epochs: number[] }>(body);
    return { cells: new Map(raw.cells), epochs: raw.epochs };
  },
  encode: (state) =>
    encodeJson({
      cells: [...state.cells].sort(([a], [b]) => a.localeCompare(b)),
      epochs: state.epochs,
    }),
  apply: (state, payload) => {
    for (const op of decodeJson<CounterOp[]>(payload)) {
      const actual = state.cells.get(op.cell) ?? 0;
      if (actual !== op.expect) {
        throw new LostUpdateError(op.cell, op.expect, actual);
      }
      state.cells.set(op.cell, op.set);
    }
  },
  rebase: (state, model, _fromEpoch, toEpoch) => {
    if (model !== undefined) {
      const { version } = decodeJson<{ version: unknown }>(model);
      if (version !== toEpoch) {
        throw new WrongModelError(toEpoch, version);
      }
    }
    return {
      cells: new Map(state.cells),
      epochs: [...state.epochs, model === undefined ? -toEpoch : toEpoch],
    };
  },
};

/** Reads a counter and commits it plus one: the read-modify-write an edit's expected value guards. */
export function increment(cell: string, padBytes = 0): Planner<CounterState, number> {
  return (state) => {
    const current = state.cells.get(cell) ?? 0;
    const op: CounterOp = {
      cell,
      expect: current,
      set: current + 1,
      ...(padBytes > 0 ? { pad: 'x'.repeat(padBytes) } : {}),
    };
    return { payload: encodeJson([op]), result: current + 1 };
  };
}

/** Plain object form of a state, for equality checks. */
export function plain(state: CounterState): { cells: Record<string, number>; epochs: number[] } {
  return {
    cells: Object.fromEntries([...state.cells].sort(([a], [b]) => a.localeCompare(b))),
    epochs: [...state.epochs],
  };
}

export interface FoldResult {
  readonly state: CounterState;
  readonly epoch: number;
  /** For each delta entry's commit id: the value of the counter it changed, right after it. */
  readonly valueAfter: Map<string, number>;
  /** State after each version, as plain objects. */
  readonly states: Map<number, ReturnType<typeof plain>>;
}

/**
 * The reference: replays a whole history in order, one entry at a time, with no cache, no
 * base and no concurrency. Every replica must agree with it.
 */
export async function foldHistory(
  entries: readonly LogEntry[],
  blobs: BlobStore,
): Promise<FoldResult> {
  let state: CounterState | undefined;
  let epoch = 0;
  const valueAfter = new Map<string, number>();
  const states = new Map<number, ReturnType<typeof plain>>();
  for (const entry of entries) {
    const stored = entry.blobKey === undefined ? entry.payload : await blobs.get(entry.blobKey);
    const body = stored === undefined ? undefined : openBody('test entry', stored).body;
    const model = entry.modelKey === undefined ? undefined : await blobs.get(entry.modelKey);
    switch (entry.kind) {
      case 'genesis':
        state =
          body === undefined ? counterMachine.empty(model) : counterMachine.decode(body, model);
        epoch = entry.epoch;
        break;
      case 'delta': {
        if (state === undefined || body === undefined) {
          throw new Error(`delta ${entry.version} before genesis or without payload`);
        }
        counterMachine.apply(state, body);
        const [op] = decodeJson<CounterOp[]>(body);
        if (op !== undefined) {
          valueAfter.set(entry.commitId, state.cells.get(op.cell) ?? 0);
        }
        break;
      }
      case 'base':
        if (body === undefined) {
          throw new Error(`base ${entry.version} without blob`);
        }
        state = counterMachine.decode(body);
        break;
      case 'freeze':
        break;
      case 'thaw':
        if (state !== undefined && entry.epoch > epoch) {
          state = counterMachine.rebase(state, model, epoch, entry.epoch);
          epoch = entry.epoch;
        }
        break;
    }
    if (state !== undefined) {
      states.set(entry.version, plain(state));
    }
  }
  if (state === undefined) {
    throw new Error('history has no genesis');
  }
  return { state, epoch, valueAfter, states };
}

export function genesis(scenarioId: string, epoch = 1, blobKey?: string): LogEntry {
  return {
    scenarioId,
    version: 1,
    commitId: `genesis-${scenarioId}`,
    attempt: 1,
    epoch,
    kind: 'genesis',
    at: 0,
    ...(blobKey === undefined ? {} : { blobKey }),
  };
}

/** A log that runs hooks around appends, to stage races at exact points. */
export class HookedLog implements LogStore {
  public beforeAppend: ((entry: LogEntry) => Promise<void>) | undefined;
  public interceptAppend:
    ((entry: LogEntry, next: () => Promise<boolean>) => Promise<boolean>) | undefined;

  public constructor(private readonly inner: LogStore) {}

  public tail(scenarioId: string): Promise<LogEntry | undefined> {
    return this.inner.tail(scenarioId);
  }
  public range(scenarioId: string, from: number, to: number): Promise<LogEntry[]> {
    return this.inner.range(scenarioId, from, to);
  }
  public get(scenarioId: string, version: number): Promise<LogEntry | undefined> {
    return this.inner.get(scenarioId, version);
  }
  public async append(entry: LogEntry): Promise<boolean> {
    await this.beforeAppend?.(entry);
    const next = (): Promise<boolean> => this.inner.append(entry);
    return this.interceptAppend === undefined ? next() : this.interceptAppend(entry, next);
  }
  public basePointer(scenarioId: string): Promise<BasePointer | undefined> {
    return this.inner.basePointer(scenarioId);
  }
  public advanceBase(pointer: BasePointer): Promise<boolean> {
    return this.inner.advanceBase(pointer);
  }
  public modelHead(): Promise<ModelHead> {
    return this.inner.modelHead();
  }
  public switchModel(change: ModelSwitch): Promise<boolean> {
    return this.inner.switchModel(change);
  }
  public expireThrough(scenarioId: string, version: number): Promise<void> {
    return this.inner.expireThrough(scenarioId, version);
  }
}

/** A fault plan that plays `faults` in order for the given points, then nothing. */
export function scriptedFaults(
  script: Partial<Record<string, readonly ('none' | 'fail_before' | 'fail_after' | 'lost_ack')[]>>,
): (point: string) => 'none' | 'fail_before' | 'fail_after' | 'lost_ack' {
  const cursors = new Map<string, number>();
  return (point) => {
    const steps = script[point];
    if (steps === undefined) {
      return 'none';
    }
    const index = cursors.get(point) ?? 0;
    cursors.set(point, index + 1);
    return steps[index] ?? 'none';
  };
}

/**
 * A cell-level state for the value-count tests (design §14): values by measure, intersection
 * and week, laid out on a model that lists its intersections. Empty cells are absent.
 */
export interface CellState {
  readonly cells: Map<string, number>;
  readonly intersections: Set<string>;
}

interface CellOp {
  readonly measureId: string;
  readonly intersectionId: string;
  readonly week: string;
  readonly expect: number | null;
  readonly set: number | null;
}

interface CellPayload {
  readonly ops: readonly CellOp[];
  readonly effects: readonly CountEffect[];
}

/** A stand-in model document for cell states: its version and its intersections. */
export function cellModelDocument(version: number, intersections: readonly string[]): Uint8Array {
  return encodeJson({ version, intersections: [...intersections].sort() });
}

export function cellKey(measureId: string, intersectionId: string, week: string): string {
  return `${measureId}|${intersectionId}|${week}`;
}

function splitCellKey(key: string): [string, string, string] {
  const [measureId = '', intersectionId = '', week = ''] = key.split('|');
  return [measureId, intersectionId, week];
}

/** The counts of a state, recounted from its values: the truth the index must match. */
export function recount(state: CellState): ValueCounts {
  const counts = new ValueCounts();
  for (const key of state.cells.keys()) {
    const [measureId, intersectionId] = splitCellKey(key);
    counts.add(measureId, intersectionId, 1);
  }
  return counts;
}

/** Thrown when a rebase would drop an intersection that holds values: a guard was skipped. */
export class DroppedValuesError extends Error {
  public constructor(intersectionId: string) {
    super(`the model drops intersection ${intersectionId}, which still holds values`);
    this.name = 'DroppedValuesError';
  }
}

export const cellMachine: StateMachine<CellState> = {
  empty: (model) => ({
    cells: new Map(),
    intersections: new Set(
      model === undefined ? [] : decodeJson<{ intersections: string[] }>(model).intersections,
    ),
  }),
  decode: (body) => {
    const raw = decodeJson<{ cells: [string, number][]; intersections: string[] }>(body);
    return { cells: new Map(raw.cells), intersections: new Set(raw.intersections) };
  },
  encode: (state) => {
    const counts = recount(state);
    return encodeJson({
      cells: [...state.cells].sort(([a], [b]) => a.localeCompare(b)),
      intersections: [...state.intersections].sort(),
      counts: counts.rows(),
    });
  },
  apply: (state, payload) => {
    for (const op of decodeJson<CellPayload>(payload).ops) {
      const key = cellKey(op.measureId, op.intersectionId, op.week);
      const actual = state.cells.get(key) ?? null;
      if (actual !== op.expect) {
        throw new LostUpdateError(key, op.expect ?? Number.NaN, actual ?? Number.NaN);
      }
      if (op.set === null) {
        state.cells.delete(key);
      } else {
        state.cells.set(key, op.set);
      }
    }
  },
  rebase: (state, model) => {
    if (model === undefined) {
      return state;
    }
    const intersections = new Set(decodeJson<{ intersections: string[] }>(model).intersections);
    for (const key of state.cells.keys()) {
      const [, intersectionId] = splitCellKey(key);
      if (!intersections.has(intersectionId)) {
        throw new DroppedValuesError(intersectionId);
      }
    }
    return { cells: new Map(state.cells), intersections };
  },
};

/** Where the cell machine keeps counts: a count section in each base, effects in each delta. */
export const cellCountSource: CountSource = {
  stateCounts: (body) =>
    ValueCounts.from(decodeJson<{ counts: [string, string, number][] }>(body).counts),
  deltaEffects: (payload) => decodeJson<CellPayload>(payload).effects,
};

export interface CellEdit {
  readonly measureId: string;
  readonly intersectionId: string;
  readonly week: string;
  /** `null` clears the cell. */
  readonly value: number | null;
}

/**
 * Plans an edit the way the service's planner will: on the current state, recording each cell's
 * old value (the lost-update check) and the count effects of the whole batch. Cells on an
 * intersection the current model does not have are skipped, as the API rejects them.
 * `skipClearEffects` plants the bug of forgetting the effect of a cleared cell.
 */
export function editCells(
  edits: readonly CellEdit[],
  options: { readonly skipClearEffects?: boolean } = {},
): Planner<CellState, number> {
  return (state) => {
    const ops: CellOp[] = [];
    const pending = new Map<string, number | null>();
    for (const edit of edits) {
      if (!state.intersections.has(edit.intersectionId)) {
        continue;
      }
      const key = cellKey(edit.measureId, edit.intersectionId, edit.week);
      const before = pending.has(key) ? (pending.get(key) ?? null) : (state.cells.get(key) ?? null);
      if (before === edit.value) {
        continue;
      }
      ops.push({ ...edit, expect: before, set: edit.value });
      pending.set(key, edit.value);
    }
    if (ops.length === 0) {
      return { result: 0 };
    }
    const effects = countEffects(
      ops
        .filter((op) => !(options.skipClearEffects === true && op.set === null))
        .map((op) => ({
          measureId: op.measureId,
          intersectionId: op.intersectionId,
          before: op.expect,
          after: op.set,
        })),
    );
    return { payload: encodeJson({ ops, effects } satisfies CellPayload), result: ops.length };
  };
}
