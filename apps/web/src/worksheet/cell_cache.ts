import {
  MAX_QUERY_MEASURES,
  MAX_QUERY_PERIODS,
  MAX_QUERY_ROWS,
  type CellMeta,
  type CellQuery,
  type CellQueryResult,
  type Versions,
} from '@demandpro/domain';
import {
  pathKey,
  type DimensionIndex,
  type MeasureRow,
  type NodePath,
  type ProjectedRow,
  type TimeColumn,
} from '@demandpro/hierarchy';
import type { WorksheetController } from './worksheet_controller';

/** Entries kept before the least recently used are dropped (tech spec §10.3). */
export const CELL_CACHE_LIMIT = 200_000;
/** The staleness poll interval (§10.3). */
export const STALENESS_POLL_MS = 60_000;

/** What the cache needs from the API. */
export interface CellFetcher {
  cellsQuery(query: CellQuery): Promise<CellQueryResult>;
  versions(scenarioId: string): Promise<Versions>;
}

export interface CachedCell {
  readonly value: number | null;
  readonly meta: CellMeta;
}

interface Entry extends CachedCell {
  readonly scenarioId: string;
  readonly measureId: string;
  readonly periodId: string;
  /** Slicer members and row-path members together: dimension id → member id. */
  readonly tuple: Readonly<Record<string, string>>;
}

export interface CellRequestInput {
  readonly scenarioId: string | undefined;
  readonly slicers: Readonly<Record<string, string>>;
  readonly rows: readonly ProjectedRow[];
  readonly columns: readonly TimeColumn[];
}

/** The cell an edit changed, in the terms of the edit request (row + slicer members). */
export interface EditedScope {
  readonly scenarioId: string;
  readonly measureId: string;
  readonly members: Readonly<Record<string, string>>;
  readonly periodId: string;
}

/** The hierarchies overlap is checked against (leaf ranges, §9.1). */
export interface OverlapIndexes {
  readonly dimensions: ReadonlyMap<string, DimensionIndex>;
  readonly timeIndex: DimensionIndex;
}

export interface CellCacheOptions {
  readonly fetcher: CellFetcher;
  readonly worksheetId: string;
  /** Default {@link CELL_CACHE_LIMIT}. */
  readonly maxEntries?: number;
  /** Called with the new model version, before the cache is cleared; reload metadata here. */
  readonly onModelVersionChange?: (modelVersion: number) => void | Promise<void>;
  /** Receives fetch failures; the cells stay uncached and are requested again later. */
  readonly onError?: (error: unknown) => void;
}

function slicerKeyOf(slicers: Readonly<Record<string, string>>): string {
  return Object.entries(slicers)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dimension, member]) => `${dimension}=${member}`)
    .join(',');
}

/** The key of one cached cell: `scenario|slicerKey|rowPathKey|measure|period`. */
export function cellKey(
  scenarioId: string,
  slicers: Readonly<Record<string, string>>,
  rowPath: NodePath,
  measureId: string,
  periodId: string,
): string {
  return `${scenarioId}|${slicerKeyOf(slicers)}|${pathKey(rowPath)}|${measureId}|${periodId}`;
}

function membersOf(path: NodePath): Record<string, string> {
  return Object.fromEntries(path.map((node) => [node.dimensionId, node.memberId]));
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/** Leaf ranges of two members intersect: one is an ancestor-or-self of the other. */
function overlaps(index: DimensionIndex, a: string, b: string): boolean {
  const first = index.idToIndex.get(a);
  const second = index.idToIndex.get(b);
  if (first === undefined || second === undefined) {
    // An unknown member cannot be ruled out, so treat it as affected.
    return true;
  }
  return (
    (index.leafLo[first] as number) < (index.leafHi[second] as number) &&
    (index.leafLo[second] as number) < (index.leafHi[first] as number)
  );
}

/**
 * Measure id → the measures whose aggregation is weighted by it. An edit of a weight changes
 * the cached values of its dependants as well (tech spec §10.3).
 */
export function weightedDependants(
  measures: ReadonlyArray<{ id: string; aggregation: { weightMeasureId?: string | undefined } }>,
): ReadonlyMap<string, readonly string[]> {
  const dependants = new Map<string, string[]>();
  for (const measure of measures) {
    const weight = measure.aggregation.weightMeasureId;
    if (weight !== undefined) {
      dependants.set(weight, [...(dependants.get(weight) ?? []), measure.id]);
    }
  }
  return dependants;
}

/**
 * Client-side cache of aggregated cell values (tech spec §10.3). Keys are by member, so
 * expanding and collapsing never invalidates anything: cells that are already cached are not
 * fetched again. After an edit, entries whose scope overlaps the edited scope are dropped and
 * the visible cells are fetched again. Requests are batched within the API caps.
 */
export class CellCache {
  private readonly entries = new Map<string, Entry>();
  /** Cell key → the id of the fetch that is bringing it. */
  private readonly inflight = new Map<string, number>();
  private fetches = 0;
  private readonly listeners = new Set<() => void>();
  private readonly versions = new Map<string, Versions>();
  private readonly maxEntries: number;
  /** Bumped by every invalidation; answers fetched before it are dropped. */
  private generation = 0;
  private lastRequest: CellRequestInput | undefined;
  /** The fetches that are running, so a caller can wait for the cache to settle. */
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly options: CellCacheOptions) {
    this.maxEntries = options.maxEntries ?? CELL_CACHE_LIMIT;
  }

  get size(): number {
    return this.entries.size;
  }

  /** The cached cell of a measure row and period, or `undefined` while it is not loaded. */
  getCell(
    scenarioId: string,
    slicers: Readonly<Record<string, string>>,
    rowPath: NodePath,
    measureId: string,
    periodId: string,
  ): CachedCell | undefined {
    const key = cellKey(scenarioId, slicers, rowPath, measureId, periodId);
    const entry = this.entries.get(key);
    if (entry === undefined) {
      return undefined;
    }
    // Most recently used goes last.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  /** Calls `listener` whenever cells arrive or are dropped. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * Fetches the cells of the given rows and columns that are neither cached nor already on
   * their way. Only measure rows hold values; the total column of an expanded period reads the
   * same cell as the period itself.
   */
  async request(input: CellRequestInput): Promise<void> {
    this.lastRequest = input;
    const { scenarioId, slicers } = input;
    if (scenarioId === undefined) {
      return;
    }
    const periodIds = [...new Set(input.columns.map((column) => column.periodId))];
    const measureRows = input.rows.filter((row): row is MeasureRow => row.kind === 'measure');

    // Rows missing at least one period, grouped by the set of measures their path needs, so a
    // terminal member's measures share one query.
    const byPath = new Map<string, { path: NodePath; measures: Map<string, string[]> }>();
    for (const row of measureRows) {
      const missing = periodIds.filter((periodId) => {
        const key = cellKey(scenarioId, slicers, row.path, row.measureId, periodId);
        return !this.entries.has(key) && !this.inflight.has(key);
      });
      if (missing.length === 0) {
        continue;
      }
      const id = pathKey(row.path);
      const group = byPath.get(id) ?? { path: row.path, measures: new Map() };
      group.measures.set(row.measureId, missing);
      byPath.set(id, group);
    }
    const groups = new Map<
      string,
      { measureIds: string[]; paths: NodePath[]; periods: Set<string> }
    >();
    for (const { path, measures } of byPath.values()) {
      const measureIds = [...measures.keys()].sort();
      const id = measureIds.join(',');
      const group = groups.get(id) ?? { measureIds, paths: [], periods: new Set() };
      group.paths.push(path);
      for (const missing of measures.values()) {
        missing.forEach((periodId) => group.periods.add(periodId));
      }
      groups.set(id, group);
    }

    const queries: Array<{ paths: NodePath[]; measureIds: string[]; periodIds: string[] }> = [];
    for (const group of groups.values()) {
      for (const measureIds of chunk(group.measureIds, MAX_QUERY_MEASURES)) {
        for (const paths of chunk(group.paths, MAX_QUERY_ROWS)) {
          for (const periods of chunk([...group.periods], MAX_QUERY_PERIODS)) {
            queries.push({ paths, measureIds, periodIds: periods });
          }
        }
      }
    }
    await Promise.all(
      queries.map((query) => {
        const fetch = this.run(scenarioId, slicers, query);
        this.running.add(fetch);
        return fetch.finally(() => this.running.delete(fetch));
      }),
    );
  }

  /** Resolves once no fetch is running, including fetches started while it waits. */
  async idle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running]);
    }
  }

  private async run(
    scenarioId: string,
    slicers: Readonly<Record<string, string>>,
    query: { paths: NodePath[]; measureIds: string[]; periodIds: string[] },
  ): Promise<void> {
    const keys = query.paths.flatMap((path) =>
      query.measureIds.flatMap((measureId) =>
        query.periodIds.map((periodId) => cellKey(scenarioId, slicers, path, measureId, periodId)),
      ),
    );
    const fetchId = (this.fetches += 1);
    keys.forEach((key) => this.inflight.set(key, fetchId));
    const generation = this.generation;
    try {
      const result = await this.options.fetcher.cellsQuery({
        scenarioId,
        worksheetId: this.options.worksheetId,
        rows: query.paths.map((path) => ({ members: membersOf(path) })),
        slicers: { ...slicers },
        measureIds: query.measureIds,
        periodIds: query.periodIds,
      });
      if (generation !== this.generation) {
        // An edit or version change landed while this was in flight; these values may be stale.
        return;
      }
      query.paths.forEach((path, row) => {
        query.measureIds.forEach((measureId, measure) => {
          const meta = result.meta[row]?.[measure];
          const values = result.values[row]?.[measure];
          if (meta === undefined || values === undefined) {
            return;
          }
          query.periodIds.forEach((periodId, period) => {
            this.store(
              {
                scenarioId,
                measureId,
                periodId,
                tuple: { ...slicers, ...membersOf(path) },
                value: values[period] ?? null,
                meta,
              },
              cellKey(scenarioId, slicers, path, measureId, periodId),
            );
          });
        });
      });
      this.notify();
      await this.observeVersions(scenarioId, result.versions);
    } catch (error) {
      this.options.onError?.(error);
    } finally {
      // A fetch that was overtaken by an invalidation no longer owns its keys.
      keys.forEach((key) => {
        if (this.inflight.get(key) === fetchId) {
          this.inflight.delete(key);
        }
      });
    }
  }

  private store(entry: Entry, key: string): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  /**
   * Drops every entry that an edit of `edited` can have changed: entries of the edited measure
   * (and of measures weighted by it) whose row-path members and period are ancestors-or-self or
   * descendants of the edited members and period (tech spec §10.3). Returns how many were
   * dropped. The visible cells are then fetched again.
   */
  invalidateOverlapping(
    edited: EditedScope,
    indexes: OverlapIndexes,
    dependants: ReadonlyMap<string, readonly string[]> = new Map(),
  ): number {
    const measures = new Set([edited.measureId, ...(dependants.get(edited.measureId) ?? [])]);
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.scenarioId !== edited.scenarioId || !measures.has(entry.measureId)) {
        continue;
      }
      if (!overlaps(indexes.timeIndex, entry.periodId, edited.periodId)) {
        continue;
      }
      const touched = Object.entries(edited.members).every(([dimensionId, memberId]) => {
        const cached = entry.tuple[dimensionId];
        const index = indexes.dimensions.get(dimensionId);
        // A measure that is not defined over the dimension (D15) spans all of it.
        return cached === undefined || index === undefined || overlaps(index, cached, memberId);
      });
      if (touched) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    this.generation += 1;
    this.inflight.clear();
    this.notify();
    void this.refresh();
    return removed;
  }

  /** Drops every entry of a scenario and fetches the visible cells again. */
  clearScenario(scenarioId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.scenarioId === scenarioId) {
        this.entries.delete(key);
      }
    }
    this.generation += 1;
    this.inflight.clear();
    this.notify();
    void this.refresh();
  }

  /** Drops everything and fetches the visible cells again. */
  clear(): void {
    this.entries.clear();
    this.versions.clear();
    this.generation += 1;
    this.inflight.clear();
    this.notify();
    void this.refresh();
  }

  /** Fetches the cells of the last request that are missing. */
  refresh(): Promise<void> {
    return this.lastRequest === undefined ? Promise.resolve() : this.request(this.lastRequest);
  }

  /**
   * Records the versions the server reports. A new scenario version clears that scenario's
   * entries; a new model version first lets the owner reload metadata, then clears everything.
   * The first observation only records.
   */
  async observeVersions(scenarioId: string, versions: Versions): Promise<void> {
    const known = this.versions.get(scenarioId);
    this.versions.set(scenarioId, versions);
    if (known === undefined) {
      return;
    }
    if (known.model !== versions.model) {
      try {
        await this.options.onModelVersionChange?.(versions.model);
      } catch (error) {
        this.options.onError?.(error);
      }
      this.clear();
      this.versions.set(scenarioId, versions);
    } else if (known.scenario !== versions.scenario) {
      this.clearScenario(scenarioId);
    }
  }

  /**
   * Records the versions an edit of ours produced. When the scenario moved by exactly our own
   * edit (one version), the targeted invalidation of the edit has already dropped what it
   * changed and nothing else needs to go. A bigger jump means someone else changed the scenario
   * too, which {@link observeVersions} treats as stale. The first observation only records.
   */
  async acknowledgeEdit(scenarioId: string, versions: Versions): Promise<void> {
    const known = this.versions.get(scenarioId);
    if (
      known !== undefined &&
      known.model === versions.model &&
      versions.scenario === known.scenario + 1
    ) {
      this.versions.set(scenarioId, versions);
      return;
    }
    await this.observeVersions(scenarioId, versions);
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }
}

/** Sends the controller's cell requests to the cache. Returns the disconnect function. */
export function connectCellCache(controller: WorksheetController, cache: CellCache): () => void {
  return controller.onCellRequest((request) => {
    void cache.request({
      scenarioId: request.scenarioId,
      slicers: controller.getViewModel().slicers,
      rows: request.rows,
      columns: request.columns,
    });
  });
}

/** The browser facilities the staleness monitor needs; replaceable for tests. */
export interface MonitorEnvironment {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  /** Calls `listener` when the window regains focus. Returns the unsubscribe function. */
  onFocus(listener: () => void): () => void;
}

function browserEnvironment(): MonitorEnvironment {
  return {
    setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
    clearInterval: (handle) => globalThis.clearInterval(handle as number),
    onFocus: (listener) => {
      if (typeof window === 'undefined') {
        return () => undefined;
      }
      window.addEventListener('focus', listener);
      return () => window.removeEventListener('focus', listener);
    },
  };
}

export interface StalenessMonitorOptions {
  readonly cache: CellCache;
  readonly fetcher: Pick<CellFetcher, 'versions'>;
  /** The scenario on screen; nothing is polled while it is undefined. */
  readonly getScenarioId: () => string | undefined;
  readonly intervalMs?: number;
  readonly environment?: MonitorEnvironment;
  readonly onError?: (error: unknown) => void;
}

/** Polls `/versions` on focus and every 60 s, and hands the answer to the cache. */
export class StalenessMonitor {
  private readonly environment: MonitorEnvironment;
  private timer: unknown;
  private stopFocus: (() => void) | undefined;
  private checking = false;

  constructor(private readonly options: StalenessMonitorOptions) {
    this.environment = options.environment ?? browserEnvironment();
  }

  start(): void {
    if (this.timer !== undefined) {
      return;
    }
    this.timer = this.environment.setInterval(
      () => void this.check(),
      this.options.intervalMs ?? STALENESS_POLL_MS,
    );
    this.stopFocus = this.environment.onFocus(() => void this.check());
  }

  stop(): void {
    if (this.timer !== undefined) {
      this.environment.clearInterval(this.timer);
      this.timer = undefined;
    }
    this.stopFocus?.();
    this.stopFocus = undefined;
  }

  /** One check. A check that is still running is not started twice. */
  async check(): Promise<void> {
    const scenarioId = this.options.getScenarioId();
    if (scenarioId === undefined || this.checking) {
      return;
    }
    this.checking = true;
    try {
      await this.options.cache.observeVersions(
        scenarioId,
        await this.options.fetcher.versions(scenarioId),
      );
    } catch (error) {
      // A failed poll is retried at the next tick; the cache stays as it is.
      this.options.onError?.(error);
    } finally {
      this.checking = false;
    }
  }
}
