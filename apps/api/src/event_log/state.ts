import type { Delta } from './types';

/** The state of one scenario: cell values by key, and the keys that are held. */
export interface ScenarioState {
  readonly cells: Map<string, number>;
  readonly holds: Set<string>;
}

export function emptyState(): ScenarioState {
  return { cells: new Map(), holds: new Set() };
}

export function cloneState(state: ScenarioState): ScenarioState {
  return { cells: new Map(state.cells), holds: new Set(state.holds) };
}

/** Applies one delta part. A `null` value removes the cell; `held: false` releases the hold. */
export function applyDelta(state: ScenarioState, delta: Delta): void {
  for (const [key, value] of delta.cells) {
    if (value === null) {
      state.cells.delete(key);
    } else {
      state.cells.set(key, value);
    }
  }
  for (const [key, held] of delta.holds) {
    if (held) {
      state.holds.add(key);
    } else {
      state.holds.delete(key);
    }
  }
}

/** A canonical text of the state. Two states are equal exactly when their digests are. */
export function stateDigest(state: ScenarioState): string {
  const cells = [...state.cells].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const holds = [...state.holds].sort();
  return JSON.stringify({ cells, holds });
}

/** The body of a base blob. */
export interface BaseBlob {
  readonly version: number;
  readonly modelVersion: number;
  readonly cells: ReadonlyArray<readonly [string, number]>;
  readonly holds: readonly string[];
}

export function serializeBase(version: number, modelVersion: number, state: ScenarioState): string {
  const blob: BaseBlob = {
    version,
    modelVersion,
    cells: [...state.cells].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    holds: [...state.holds].sort(),
  };
  return JSON.stringify(blob);
}

export function parseBase(text: string): { blob: BaseBlob; state: ScenarioState } {
  const blob = JSON.parse(text) as BaseBlob;
  return { blob, state: { cells: new Map(blob.cells), holds: new Set(blob.holds) } };
}
