import type { BlobStore, LogStore } from './log_store';
import { CorruptLogError, type LogEntry } from './log_types';
import { ENTRY_FORMAT_POLICY, openBody } from './stored_format';

/**
 * How many non-null cells each measure holds on each intersection, summed over the weeks. The
 * D16 guards ask this before a measure, a member's subtree or the calendar structure goes away
 * (design §14). Keyed by id, not by layout position, so counts carry across model epochs.
 */
export class ValueCounts {
  private readonly byMeasure = new Map<string, Map<string, number>>();

  public static from(rows: Iterable<readonly [string, string, number]>): ValueCounts {
    const counts = new ValueCounts();
    for (const [measureId, intersectionId, count] of rows) {
      counts.add(measureId, intersectionId, count);
    }
    return counts;
  }

  /** Changes one count. A count below zero means the recorded effects are wrong. */
  public add(measureId: string, intersectionId: string, delta: number): void {
    if (delta === 0) {
      return;
    }
    let row = this.byMeasure.get(measureId);
    if (row === undefined) {
      row = new Map();
      this.byMeasure.set(measureId, row);
    }
    const next = (row.get(intersectionId) ?? 0) + delta;
    if (next < 0 || !Number.isInteger(next)) {
      throw new CorruptLogError(
        `value count of measure ${measureId} on intersection ${intersectionId} would be ${next}`,
      );
    }
    if (next === 0) {
      row.delete(intersectionId);
      if (row.size === 0) {
        this.byMeasure.delete(measureId);
      }
    } else {
      row.set(intersectionId, next);
    }
  }

  public apply(effects: Iterable<CountEffect>): void {
    for (const effect of effects) {
      this.add(effect.measureId, effect.intersectionId, effect.delta);
    }
  }

  /** Adds another scenario's counts: the guards count across every scenario. */
  public addAll(other: ValueCounts): void {
    for (const [measureId, intersectionId, count] of other.rows()) {
      this.add(measureId, intersectionId, count);
    }
  }

  public get(measureId: string, intersectionId: string): number {
    return this.byMeasure.get(measureId)?.get(intersectionId) ?? 0;
  }

  /** Non-null cells per measure, for the measures that have any. */
  public totals(): Map<string, number> {
    return this.totalsWhere(() => true);
  }

  /**
   * Non-null cells per measure on the intersections `includes` accepts, such as those that
   * contain a member of a subtree about to be deleted. Measures with none are left out.
   */
  public totalsWhere(includes: (intersectionId: string) => boolean): Map<string, number> {
    const totals = new Map<string, number>();
    for (const [measureId, row] of this.byMeasure) {
      let total = 0;
      for (const [intersectionId, count] of row) {
        if (includes(intersectionId)) {
          total += count;
        }
      }
      if (total > 0) {
        totals.set(measureId, total);
      }
    }
    return totals;
  }

  /** Every non-zero count as `[measureId, intersectionId, count]`, in a stable order. */
  public rows(): [string, string, number][] {
    const rows: [string, string, number][] = [];
    for (const [measureId, row] of this.byMeasure) {
      for (const [intersectionId, count] of row) {
        rows.push([measureId, intersectionId, count]);
      }
    }
    return rows.sort(([m1, i1], [m2, i2]) => m1.localeCompare(m2) || i1.localeCompare(i2));
  }
}

/** What one delta does to one count. Recorded by the planner, which knows each cell's old value. */
export interface CountEffect {
  readonly measureId: string;
  readonly intersectionId: string;
  readonly delta: number;
}

/** A cell a planner is about to change. `null` and `NaN` both mean empty. */
export interface CellChange {
  readonly measureId: string;
  readonly intersectionId: string;
  readonly before: number | null;
  readonly after: number | null;
}

function isValue(value: number | null): boolean {
  return value !== null && !Number.isNaN(value);
}

/**
 * The count effects of a set of cell changes: +1 for each cell that gains a value, -1 for each
 * that loses one, summed per measure and intersection. Changes between two values cancel out,
 * so a spread that rewrites thousands of filled cells records nothing.
 */
export function countEffects(changes: Iterable<CellChange>): CountEffect[] {
  const sums = new ValueCountDeltas();
  for (const change of changes) {
    const delta = Number(isValue(change.after)) - Number(isValue(change.before));
    sums.add(change.measureId, change.intersectionId, delta);
  }
  return sums.effects();
}

/** Signed sums per measure and intersection, unlike `ValueCounts`, which never goes below zero. */
class ValueCountDeltas {
  private readonly sums = new Map<string, Map<string, number>>();

  public add(measureId: string, intersectionId: string, delta: number): void {
    if (delta === 0) {
      return;
    }
    let row = this.sums.get(measureId);
    if (row === undefined) {
      row = new Map();
      this.sums.set(measureId, row);
    }
    row.set(intersectionId, (row.get(intersectionId) ?? 0) + delta);
  }

  public effects(): CountEffect[] {
    const effects: CountEffect[] = [];
    for (const [measureId, row] of this.sums) {
      for (const [intersectionId, delta] of row) {
        if (delta !== 0) {
          effects.push({ measureId, intersectionId, delta });
        }
      }
    }
    return effects;
  }
}

/**
 * Where the counts live in the log's payloads. In the service, a base blob has a count section
 * after its header (computed from the values when the base is written, never summed), and a
 * delta payload has a section with its planner's effects.
 */
export interface CountSource {
  /** The counts of a whole state, from a base blob (a compaction, an import or a copy). */
  stateCounts(body: Uint8Array): ValueCounts;
  /** The effects a delta payload recorded. */
  deltaEffects(payload: Uint8Array): readonly CountEffect[];
}

/**
 * The counts of a scenario at `version`, read from the log without building its state: the
 * counts of the latest base at or below `version`, plus the effects of the entries after it.
 * Used by `prepare` while the scenario is frozen at `version`, so the entries cannot change.
 */
export async function countsAt(
  log: LogStore,
  blobs: BlobStore,
  source: CountSource,
  scenarioId: string,
  version: number,
): Promise<ValueCounts> {
  const pointer = await log.basePointer(scenarioId);
  let counts = new ValueCounts();
  let from = 1;
  if (pointer !== undefined && pointer.version <= version) {
    counts = source.stateCounts(
      openBody(
        `base ${pointer.blobKey} of scenario ${scenarioId}`,
        await requiredBlob(blobs, pointer.blobKey, scenarioId),
      ).body,
    );
    from = pointer.version + 1;
  }
  if (from > version) {
    return counts;
  }
  const entries = await log.range(scenarioId, from, version);
  if (entries.length !== version - from + 1) {
    throw new CorruptLogError(
      `scenario ${scenarioId} is missing entries between ${from} and ${version}`,
    );
  }
  const bodies = await Promise.all(entries.map((entry) => bodyOf(entry, blobs)));
  for (const [index, entry] of entries.entries()) {
    const body = bodies[index];
    switch (entry.kind) {
      case 'genesis':
        counts = body === undefined ? new ValueCounts() : source.stateCounts(body);
        break;
      case 'base':
        if (body === undefined) {
          throw new CorruptLogError(`base ${scenarioId}@${entry.version} has no blob`);
        }
        counts = source.stateCounts(body);
        break;
      case 'delta':
        if (body === undefined) {
          throw new CorruptLogError(`delta ${scenarioId}@${entry.version} has no payload`);
        }
        counts.apply(source.deltaEffects(body));
        break;
      case 'freeze':
      case 'thaw':
        // Counts are by id. A thaw only drops rows, weeks and measures the guards found empty.
        break;
    }
  }
  return counts;
}

/**
 * The counts over every scenario frozen by a model change, read in parallel: what the D16
 * guards check in `prepare`.
 */
export async function frozenCounts(
  log: LogStore,
  blobs: BlobStore,
  source: CountSource,
  frozenAt: ReadonlyMap<string, number>,
): Promise<ValueCounts> {
  const perScenario = await Promise.all(
    [...frozenAt].map(([scenarioId, version]) => countsAt(log, blobs, source, scenarioId, version)),
  );
  const total = new ValueCounts();
  for (const counts of perScenario) {
    total.addAll(counts);
  }
  return total;
}

async function bodyOf(entry: LogEntry, blobs: BlobStore): Promise<Uint8Array | undefined> {
  const what = `${entry.blobKey ?? 'payload'} of scenario ${entry.scenarioId} version ${String(entry.version)}`;
  if (entry.blobKey === undefined) {
    return entry.payload === undefined
      ? undefined
      : openBody(what, entry.payload, ENTRY_FORMAT_POLICY).body;
  }
  return openBody(
    what,
    await requiredBlob(blobs, entry.blobKey, entry.scenarioId),
    ENTRY_FORMAT_POLICY,
  ).body;
}

async function requiredBlob(
  blobs: BlobStore,
  key: string,
  scenarioId: string,
): Promise<Uint8Array> {
  const body = await blobs.get(key);
  if (body === undefined) {
    throw new CorruptLogError(`scenario ${scenarioId} refers to missing blob ${key}`);
  }
  return body;
}
