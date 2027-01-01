import type { MeasureRowOfPath } from '@demandpro/hierarchy';
import type {
  AttributeCellQuery,
  AttributeCellQueryResult,
  PathStep,
  Versions,
} from '@demandpro/domain';
import { describe, expect, it, vi } from 'vitest';
import { attributeSetup } from './attribute_test_support';
import { VIEWPORT_DEBOUNCE_MS } from './attribute_worksheet_controller';
import {
  CellCache,
  StalenessMonitor,
  canonicalPath,
  cellKey,
  connectCellCache,
  pathsOverlap,
  weightedDependants,
  type CellFetcher,
  type MonitorEnvironment,
} from './cell_cache';
import { TIME } from './test_support';

const SCENARIO = 's1';

/** A fetcher whose values are a function of the request, so tests can see what was asked. */
class FakeFetcher implements CellFetcher {
  readonly queries: AttributeCellQuery[] = [];
  versionsNow: Versions = { model: 1, scenario: 1 };
  failNext = false;
  /** Resolves answers manually when set. */
  hold: Array<() => void> | undefined;
  revision = 0;

  async cellsQuery(query: AttributeCellQuery): Promise<AttributeCellQueryResult> {
    this.queries.push(query);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('network down');
    }
    const result: AttributeCellQueryResult = {
      versions: this.versionsNow,
      values: query.rows.map((_, r) =>
        query.measureIds.map((_, m) =>
          query.periodIds.map((_, p) => r * 1000 + m * 100 + p + this.revision),
        ),
      ),
      meta: query.rows.map(() => query.measureIds.map(() => ({ editable: true }))),
      lockedPeriods: [],
      cellFlags: query.rows.map(() => query.measureIds.map(() => query.periodIds.map(() => 0))),
    };
    if (this.hold !== undefined) {
      await new Promise<void>((resolve) => this.hold?.push(resolve));
    }
    return result;
  }

  async versions(): Promise<Versions> {
    return this.versionsNow;
  }
}

function build(overrides: { maxEntries?: number } = {}) {
  const fetcher = new FakeFetcher();
  const onModel = vi.fn();
  const onError = vi.fn();
  const cache = new CellCache({
    fetcher,
    worksheetId: '9',
    onModelVersionChange: onModel,
    onError,
    ...overrides,
  });
  const world = attributeSetup();
  world.controller.expandAll();
  const model = world.controller.getViewModel();
  const input = { scenarioId: SCENARIO, rows: model.rows, columns: model.columns };
  return { cache, fetcher, onModel, onError, model, input, ...world };
}

const measureRows = (rows: readonly { kind: string }[]) =>
  rows.filter((r): r is MeasureRowOfPath => r.kind === 'measure');

const valueOf = (path: readonly PathStep[], attributeId: string) =>
  path.find((step) => step.attributeId === attributeId)?.valueId;

const step = (attributeId: string, valueId: string): PathStep => ({ attributeId, valueId });

describe('cell flags', () => {
  it('keeps the server cellFlags of each cell, and 0 for a cell the answer has none for', async () => {
    const { cache, fetcher, input, model } = build();
    const query = fetcher.cellsQuery.bind(fetcher);
    fetcher.cellsQuery = async (request) => {
      const result = await query(request);
      return {
        ...result,
        // The first row of each query is overridden and held (3 | 12); the others have none.
        cellFlags: result.cellFlags.map((row, r) =>
          row.map((measure) => measure.map(() => (r === 0 ? 15 : 0))),
        ),
      };
    };
    await cache.request(input);
    const flagged = new Set<number>();
    for (const row of measureRows(model.rows)) {
      for (const column of model.columns) {
        const cell = cache.getCell(SCENARIO, row.path, row.measureId, column.periodId);
        flagged.add(cell?.flags ?? -1);
      }
    }
    expect(flagged).toEqual(new Set([0, 15]));
  });
});

describe('closed periods (D13)', () => {
  it('collects the periods the server reports as fully closed, and forgets them on clear', async () => {
    const { cache, fetcher, input } = build();
    const query = fetcher.cellsQuery.bind(fetcher);
    fetcher.cellsQuery = async (request) => ({
      ...(await query(request)),
      lockedPeriods: request.periodIds.slice(0, 1),
    });
    expect(cache.closedPeriodIds.size).toBe(0);
    await cache.request(input);
    const first = fetcher.queries[0]?.periodIds[0] as string;
    expect(cache.closedPeriodIds.has(first)).toBe(true);
    expect(cache.closedPeriodIds.size).toBeGreaterThan(0);
    cache.clear();
    expect(cache.closedPeriodIds.size).toBe(0);
    await cache.idle();
    // Fetched again after the clear, so the same periods are reported again.
    expect(cache.closedPeriodIds.has(first)).toBe(true);
  });

  it('knows no closed period while the server reports none', async () => {
    const { cache, input } = build();
    await cache.request(input);
    expect(cache.closedPeriodIds.size).toBe(0);
  });
});

describe('cell keys', () => {
  it('sorts the path by attribute id, so any order of the same values is one cell', () => {
    const path = [step('vendor', 'altos'), step('family', 'turin'), step('region', 'emea')];
    expect(canonicalPath(path).map((s) => s.attributeId)).toEqual(['family', 'region', 'vendor']);
    expect(cellKey(SCENARIO, path, 'units', 'w1')).toBe(
      cellKey(SCENARIO, [...path].reverse(), 'units', 'w1'),
    );
    expect(cellKey(SCENARIO, path, 'units', 'w1')).toBe(
      's1|family:turin/region:emea/vendor:altos|units|w1',
    );
    expect(cellKey(SCENARIO, [], 'units', 'w1')).toBe('s1||units|w1');
  });

  it('tells two scopes apart only when an attribute on both has different values', () => {
    const map = (...steps: PathStep[]) => new Map(steps.map((s) => [s.attributeId, s.valueId]));
    expect(pathsOverlap(map(step('family', 'turin')), map(step('family', 'genoa')))).toBe(false);
    expect(pathsOverlap(map(step('family', 'turin')), map(step('vendor', 'beta')))).toBe(true);
    expect(pathsOverlap(map(), map(step('family', 'turin')))).toBe(true);
    expect(
      pathsOverlap(
        map(step('family', 'turin'), step('region', 'emea')),
        map(step('region', 'emea'), step('family', 'turin'), step('vendor', 'altos')),
      ),
    ).toBe(true);
  });
});

describe('CellCache requests', () => {
  it('fetches the missing cells of the visible measure rows and columns', async () => {
    const { cache, fetcher, model, input } = build();
    await cache.request(input);
    const rows = measureRows(model.rows);
    expect(rows.length).toBeGreaterThan(0);
    // Units and capacity rows sit under the same groups, so their paths share queries.
    const paths = new Set(rows.map((row) => cellKey('', row.path, '', '')));
    const periodIds = [...new Set(model.columns.map((c) => c.periodId))];
    const asked = fetcher.queries.reduce(
      (sum, q) => sum + q.rows.length * q.measureIds.length * q.periodIds.length,
      0,
    );
    expect(asked).toBe(rows.length * periodIds.length);
    expect(
      new Set(fetcher.queries.flatMap((q) => q.rows.map((r) => cellKey('', r.path, '', '')))),
    ).toEqual(paths);
    for (const query of fetcher.queries) {
      expect(query.scenarioId).toBe(SCENARIO);
      expect(query.worksheetId).toBe('9');
      for (const row of query.rows) {
        expect(row.path).toEqual(canonicalPath(row.path));
      }
    }
    expect(cache.size).toBe(rows.length * periodIds.length);

    const first = rows[0] as MeasureRowOfPath;
    const cell = cache.getCell(SCENARIO, first.path, first.measureId, periodIds[0] as string);
    expect(cell).toMatchObject({ meta: { editable: true } });
    expect(cell?.value).not.toBeNull();
  });

  it('reads the same cell for the same values in any order', async () => {
    const { cache, model } = build();
    const columns = model.columns.slice(0, 1);
    const row = measureRows(model.rows)[0] as MeasureRowOfPath;
    await cache.request({ scenarioId: SCENARIO, rows: [row], columns });
    const periodId = columns[0]?.periodId as string;
    expect(cache.getCell(SCENARIO, [...row.path].reverse(), row.measureId, periodId)).toBe(
      cache.getCell(SCENARIO, row.path, row.measureId, periodId),
    );
  });

  it('never refetches cached cells when rows or columns are expanded and collapsed', async () => {
    const { cache, fetcher, controller } = build();
    const view = () => {
      const model = controller.getViewModel();
      return { scenarioId: SCENARIO, rows: model.rows, columns: model.columns };
    };
    controller.collapseAll();
    controller.setRowDepth(1);
    controller.setTimeDepth(1);
    const first = view();
    await cache.request(first);
    const cachedRows = new Set(
      fetcher.queries.flatMap((q) => q.rows.map((row) => cellKey('', row.path, '', ''))),
    );
    const cachedPeriods = new Set(fetcher.queries.flatMap((q) => q.periodIds));
    expect(cachedRows.size).toBeGreaterThan(0);

    // Expand Turin: new rows appear, the rows already shown are not asked for again.
    const turin = first.rows.find((r) => r.kind === 'group' && r.valueId === 'turin');
    if (turin?.kind !== 'group') throw new Error('the Turin row is expected');
    fetcher.queries.length = 0;
    controller.toggleRow(turin.path);
    await cache.request(view());
    expect(fetcher.queries.length).toBeGreaterThan(0);
    for (const query of fetcher.queries) {
      for (const row of query.rows) {
        expect(cachedRows.has(cellKey('', row.path, '', ''))).toBe(false);
      }
    }

    // Expand a quarter: only its weeks are new periods.
    fetcher.queries.length = 0;
    const quarter = controller.getViewModel().columns.find((c) => c.periodId === 'q1');
    if (quarter === undefined) throw new Error('the Q1 column is expected');
    controller.togglePeriod(quarter.path);
    await cache.request(view());
    for (const query of fetcher.queries) {
      expect(query.periodIds.some((id) => cachedPeriods.has(id))).toBe(false);
    }

    // Collapsing and expanding back fetches nothing at all.
    controller.togglePeriod(quarter.path);
    controller.toggleRow(turin.path);
    await cache.request(view());
    fetcher.queries.length = 0;
    controller.toggleRow(turin.path);
    controller.togglePeriod(quarter.path);
    await cache.request(view());
    controller.toggleRow(turin.path);
    controller.togglePeriod(quarter.path);
    await cache.request(view());
    expect(fetcher.queries).toHaveLength(0);
  });

  it('asks for the measures of a collapsed row without an All row of its own', async () => {
    const { cache, fetcher, controller } = build();
    controller.collapseAll();
    const model = controller.getViewModel();
    await cache.request({ scenarioId: SCENARIO, rows: model.rows, columns: model.columns });
    // Only the All row is shown, collapsed, so its measures read the empty path.
    expect(fetcher.queries.flatMap((q) => q.rows)).toEqual([{ path: [] }]);
    expect(fetcher.queries.flatMap((q) => q.measureIds).sort()).toEqual(['capacity', 'units']);
  });

  it('does not ask twice for cells that are already on their way', async () => {
    const { cache, fetcher, input } = build();
    fetcher.hold = [];
    const first = cache.request(input);
    const second = cache.request(input);
    await Promise.resolve();
    const count = fetcher.queries.length;
    fetcher.hold.splice(0).forEach((release) => release());
    fetcher.hold = undefined;
    await Promise.all([first, second]);
    expect(fetcher.queries).toHaveLength(count);
  });

  it('does nothing without a scenario', async () => {
    const { cache, fetcher, input } = build();
    await cache.request({ ...input, scenarioId: undefined });
    expect(fetcher.queries).toHaveLength(0);
  });

  it('batches within the API caps: 500 rows, 30 measures and 400 periods', async () => {
    const { cache, fetcher, model } = build({ maxEntries: 600_000 });
    const template = measureRows(model.rows).find((r) => r.measureId === 'units');
    if (template === undefined) throw new Error('a units row is expected');
    const rows = Array.from({ length: 1100 }, (_, i) => ({
      ...template,
      key: `k${i}`,
      path: [step('server.main', `p${i}`)],
    }));
    const column = model.columns[0];
    if (column === undefined) throw new Error('a column is expected');
    const columns = Array.from({ length: 450 }, (_, i) => ({ ...column, periodId: `w${i}` }));
    await cache.request({ scenarioId: SCENARIO, rows, columns });
    // 1100 rows → 3 chunks, 450 periods → 2 chunks.
    expect(fetcher.queries).toHaveLength(6);
    for (const query of fetcher.queries) {
      expect(query.rows.length).toBeLessThanOrEqual(500);
      expect(query.periodIds.length).toBeLessThanOrEqual(400);
      expect(query.measureIds.length).toBeLessThanOrEqual(30);
    }
    expect(cache.size).toBe(1100 * 450);
  });

  it('puts a collapsed row’s measures in one query and splits beyond 30 measures', async () => {
    const { cache, fetcher, model } = build();
    const template = measureRows(model.rows)[0];
    if (template === undefined) throw new Error('a measure row is expected');
    const rows = Array.from({ length: 35 }, (_, i) => ({
      ...template,
      key: `k${i}`,
      measureId: `m${i}`,
    }));
    await cache.request({ scenarioId: SCENARIO, rows, columns: model.columns.slice(0, 1) });
    expect(fetcher.queries.map((q) => q.measureIds.length).sort((a, b) => a - b)).toEqual([5, 30]);
  });

  it('evicts the least recently used entries beyond the limit', async () => {
    const { cache, fetcher, input } = build({ maxEntries: 5 });
    await cache.request(input);
    expect(cache.size).toBe(5);
    const last = fetcher.queries.at(-1) as AttributeCellQuery;
    const lastPath = last.rows.at(-1)?.path as PathStep[];
    const lastMeasure = last.measureIds.at(-1) as string;
    const lastPeriod = last.periodIds.at(-1) as string;
    expect(cache.getCell(SCENARIO, lastPath, lastMeasure, lastPeriod)).toBeDefined();
    const head = fetcher.queries[0] as AttributeCellQuery;
    expect(
      cache.getCell(
        SCENARIO,
        head.rows[0]?.path as PathStep[],
        head.measureIds[0] as string,
        head.periodIds[0] as string,
      ),
    ).toBeUndefined();
  });

  it('leaves failed cells uncached, reports the error and retries on the next request', async () => {
    const { cache, fetcher, onError, model } = build();
    const input = {
      scenarioId: SCENARIO,
      rows: measureRows(model.rows).slice(0, 1),
      columns: model.columns,
    };
    fetcher.failNext = true;
    await cache.request(input);
    expect(onError).toHaveBeenCalledOnce();
    expect(cache.size).toBe(0);
    await cache.request(input);
    expect(cache.size).toBeGreaterThan(0);
  });

  it('notifies subscribers when cells arrive', async () => {
    const { cache, input } = build();
    const listener = vi.fn();
    const off = cache.subscribe(listener);
    await cache.request(input);
    expect(listener).toHaveBeenCalled();
    off();
  });

  it('is fed by the controller viewport requests', async () => {
    const { cache, fetcher, controller, scheduler } = build();
    controller.setScenario(SCENARIO);
    const disconnect = connectCellCache(controller, cache);
    controller.setViewport({ firstRow: 0, lastRow: 3, firstColumn: 0, lastColumn: 2 });
    scheduler.advance(VIEWPORT_DEBOUNCE_MS);
    await vi.waitFor(() => expect(fetcher.queries.length).toBeGreaterThan(0));
    disconnect();
  });
});

describe('invalidation after an edit', () => {
  /** Caches the units cells of every visible row, so the tests can see which ones were dropped. */
  async function seeded() {
    const world = build();
    await world.cache.request(world.input);
    world.fetcher.queries.length = 0;
    return world;
  }

  /** The cached periods that meet `periodId`: itself, its ancestors and its descendants. */
  const meeting = (world: Awaited<ReturnType<typeof seeded>>, periodId: string) => {
    const at = TIME.idToIndex.get(periodId) as number;
    return [...new Set(world.model.columns.map((c) => c.periodId))].filter((other) => {
      const index = TIME.idToIndex.get(other) as number;
      return (
        (TIME.leafLo[index] as number) < (TIME.leafHi[at] as number) &&
        (TIME.leafLo[at] as number) < (TIME.leafHi[index] as number)
      );
    });
  };

  it('drops the cells of rows that may share a main item with the edited scope', async () => {
    const world = await seeded();
    const removed = world.cache.invalidateOverlapping(
      { scenarioId: SCENARIO, measureId: 'units', path: [step('family', 'turin')], periodId: 'w1' },
      TIME,
    );
    const turinRows = measureRows(world.model.rows).filter(
      (row) => row.measureId === 'units' && valueOf(row.path, 'family') === 'turin',
    );
    expect(removed).toBe(turinRows.length * meeting(world, 'w1').length);
    await vi.waitFor(() => expect(world.fetcher.queries.length).toBeGreaterThan(0));
    // Fetched again: only the dropped cells, which are the Turin ones.
    for (const query of world.fetcher.queries) {
      expect(query.measureIds).toEqual(['units']);
      for (const row of query.rows) {
        expect(valueOf(row.path, 'family')).toBe('turin');
      }
    }
  });

  it('keeps rows apart on an attribute even when the edit names other attributes', async () => {
    const world = await seeded();
    const before = world.cache.size;
    // Altos at Americas: Beta rows and EMEA rows cannot share a main item with it.
    const removed = world.cache.invalidateOverlapping(
      {
        scenarioId: SCENARIO,
        measureId: 'units',
        path: [step('region', 'americas'), step('vendor', 'altos')],
        periodId: 'w1',
      },
      TIME,
    );
    const kept = measureRows(world.model.rows).filter(
      (row) =>
        row.measureId === 'units' &&
        valueOf(row.path, 'vendor') === 'altos' &&
        valueOf(row.path, 'region') === 'americas',
    );
    expect(removed).toBe(kept.length * meeting(world, 'w1').length);
    expect(world.cache.size).toBe(before - removed);
  });

  it('removes only the edited cell and the periods that meet it for a fully named row', async () => {
    const world = await seeded();
    const row = measureRows(world.model.rows).find(
      (r) => r.measureId === 'units' && valueOf(r.path, 'server.main') === 'g1',
    );
    if (row === undefined) throw new Error('the G-1S row is expected');
    const removed = world.cache.invalidateOverlapping(
      { scenarioId: SCENARIO, measureId: 'units', path: [...row.path].reverse(), periodId: 'w1' },
      TIME,
    );
    expect(removed).toBe(meeting(world, 'w1').length);
    expect(world.cache.getCell(SCENARIO, row.path, 'units', 'w2')).toBeDefined();
  });

  it('treats an unrelated measure or scenario as unaffected', async () => {
    const world = await seeded();
    const edit = { path: [], periodId: 'y25' };
    expect(
      world.cache.invalidateOverlapping(
        { scenarioId: SCENARIO, measureId: 'price', ...edit },
        TIME,
      ),
    ).toBe(0);
    expect(
      world.cache.invalidateOverlapping({ scenarioId: 'other', measureId: 'units', ...edit }, TIME),
    ).toBe(0);
  });

  it('drops dependants of a weight measure', async () => {
    const world = await seeded();
    const dependants = weightedDependants([
      { id: 'units', aggregation: {} },
      { id: 'capacity', aggregation: { weightMeasureId: 'units' } },
    ]);
    expect(dependants.get('units')).toEqual(['capacity']);
    const row = measureRows(world.model.rows).find((r) => valueOf(r.path, 'server.main') === 'g1');
    if (row === undefined) throw new Error('the G-1S row is expected');
    const removed = world.cache.invalidateOverlapping(
      { scenarioId: SCENARIO, measureId: 'units', path: row.path, periodId: 'w1' },
      TIME,
      dependants,
    );
    // The units and the capacity cells of G-1S at Oregon.
    expect(removed).toBe(2 * meeting(world, 'w1').length);
  });

  it('refreshes every visible affected cell after a spread over the whole scope', async () => {
    const world = await seeded();
    const total = world.cache.size;
    world.cache.invalidateOverlapping(
      { scenarioId: SCENARIO, measureId: 'units', path: [], periodId: 'w1' },
      TIME,
    );
    expect(world.cache.size).toBeLessThan(total);
    await vi.waitFor(() => expect(world.cache.size).toBe(total));
    // Cells of periods apart from W1 were never dropped, so only those meeting it were fetched.
    expect(new Set(world.fetcher.queries.flatMap((q) => q.periodIds))).toEqual(
      new Set(meeting(world, 'w1')),
    );
  });

  it('drops answers that were in flight when the edit landed', async () => {
    const world = build();
    world.fetcher.hold = [];
    const pending = world.cache.request(world.input);
    await Promise.resolve();
    const first = world.fetcher.queries.length;
    world.fetcher.hold.forEach((release) => release());
    world.fetcher.hold = undefined;
    world.cache.invalidateOverlapping(
      { scenarioId: SCENARIO, measureId: 'units', path: [], periodId: 'w1' },
      TIME,
    );
    await pending;
    await vi.waitFor(() => expect(world.cache.size).toBeGreaterThan(0));
    // The first answers were discarded and the cells were fetched again.
    expect(world.fetcher.queries.length).toBeGreaterThan(first);
  });
});

describe('staleness', () => {
  it('only records the first versions it sees', async () => {
    const { cache, onModel } = build();
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    expect(onModel).not.toHaveBeenCalled();
  });

  it('clears the scenario’s entries when its version changes, then refetches visible cells', async () => {
    const { cache, fetcher, input } = build();
    await cache.request(input);
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    const first = measureRows(input.rows)[0] as MeasureRowOfPath;
    const periodId = input.columns[0]?.periodId as string;
    const before = cache.getCell(SCENARIO, first.path, first.measureId, periodId)?.value as number;
    fetcher.queries.length = 0;
    fetcher.revision = 50;
    fetcher.versionsNow = { model: 1, scenario: 2 };
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 2 });
    await vi.waitFor(() => expect(fetcher.queries.length).toBeGreaterThan(0));
    await vi.waitFor(() =>
      expect(cache.getCell(SCENARIO, first.path, first.measureId, periodId)?.value).toBe(
        before + 50,
      ),
    );
  });

  it('reloads metadata before clearing when the model version changes', async () => {
    const { cache, onModel, input } = build();
    const order: string[] = [];
    onModel.mockImplementation(async () => {
      order.push(`reload:${cache.size > 0 ? 'cached' : 'empty'}`);
    });
    cache.subscribe(() => order.push('changed'));
    await cache.request(input);
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    order.length = 0;
    await cache.observeVersions(SCENARIO, { model: 2, scenario: 1 });
    expect(onModel).toHaveBeenCalledWith(2);
    expect(order[0]).toBe('reload:cached');
    expect(order).toContain('changed');
  });

  it('does not clear when an answer reports the versions it already knew', async () => {
    const { cache, fetcher, input } = build();
    await cache.request(input);
    const size = cache.size;
    await cache.request(input);
    expect(cache.size).toBe(size);
    expect(fetcher.queries).toHaveLength(1);
  });

  it('clears a scenario that a query answer shows to have moved on', async () => {
    const { cache, fetcher, input } = build();
    await cache.request(input);
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    fetcher.versionsNow = { model: 1, scenario: 3 };
    const template = measureRows(input.rows)[0] as MeasureRowOfPath;
    const rows = [{ ...template, key: 'new', path: [step('family', 'unseen')] }];
    // A different request returns new cells at scenario version 3, which clears the old ones.
    await cache.request({ ...input, rows, columns: input.columns.slice(0, 1) });
    await vi.waitFor(() => expect(cache.size).toBeGreaterThan(0));
  });
});

describe('acknowledging our own edit', () => {
  it('keeps the cache when the scenario moved by exactly one version', async () => {
    const { cache, input } = build();
    await cache.request(input);
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    const size = cache.size;
    await cache.acknowledgeEdit(SCENARIO, { model: 1, scenario: 2 });
    expect(cache.size).toBe(size);
    // The next observation of the same version is no change.
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 2 });
    expect(cache.size).toBe(size);
  });

  it('clears the scenario when someone else edited too (a jump of more than one)', async () => {
    const { cache, fetcher, input } = build();
    await cache.request(input);
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 1 });
    fetcher.queries.length = 0;
    await cache.acknowledgeEdit(SCENARIO, { model: 1, scenario: 3 });
    // Everything was dropped and the visible cells are fetched again.
    await vi.waitFor(() => expect(fetcher.queries.length).toBeGreaterThan(0));
  });

  it('treats a model change as stale, and only records when nothing was known', async () => {
    const { cache, onModel, input } = build();
    await cache.acknowledgeEdit(SCENARIO, { model: 1, scenario: 5 });
    await cache.request(input);
    await cache.acknowledgeEdit(SCENARIO, { model: 2, scenario: 6 });
    expect(onModel).toHaveBeenCalledWith(2);
  });
});

describe('idle', () => {
  it('resolves at once with nothing running, and waits for running fetches', async () => {
    const { cache, fetcher, input } = build();
    await cache.idle();
    const started = cache.request(input);
    await cache.idle();
    expect(fetcher.queries.length).toBeGreaterThan(0);
    expect(cache.size).toBeGreaterThan(0);
    await started;
  });
});

describe('StalenessMonitor', () => {
  function environment() {
    let tick: (() => void) | undefined;
    let focus: (() => void) | undefined;
    const env: MonitorEnvironment = {
      setInterval: (callback) => {
        tick = callback;
        return 1;
      },
      clearInterval: () => {
        tick = undefined;
      },
      onFocus: (listener) => {
        focus = listener;
        return () => {
          focus = undefined;
        };
      },
    };
    return { env, tick: () => tick?.(), focus: () => focus?.(), active: () => tick !== undefined };
  }

  it('polls every 60 s and on focus, and stops when told to', async () => {
    const { cache, fetcher } = build();
    const spy = vi.spyOn(fetcher, 'versions');
    const env = environment();
    const intervals: number[] = [];
    const monitor = new StalenessMonitor({
      cache,
      fetcher,
      getScenarioId: () => SCENARIO,
      environment: {
        ...env.env,
        setInterval: (callback, ms) => {
          intervals.push(ms);
          return env.env.setInterval(callback, ms);
        },
      },
    });
    monitor.start();
    monitor.start();
    expect(intervals).toEqual([60_000]);
    env.tick();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    env.focus();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
    monitor.stop();
    expect(env.active()).toBe(false);
    env.focus();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('clears the cache when the poll sees a new scenario version', async () => {
    const { cache, fetcher, input } = build();
    await cache.request(input);
    const monitor = new StalenessMonitor({
      cache,
      fetcher,
      getScenarioId: () => SCENARIO,
      environment: environment().env,
    });
    await monitor.check();
    fetcher.versionsNow = { model: 1, scenario: 2 };
    fetcher.queries.length = 0;
    await monitor.check();
    await vi.waitFor(() => expect(fetcher.queries.length).toBeGreaterThan(0));
  });

  it('skips polling without a scenario and survives a failed poll', async () => {
    const { cache, fetcher } = build();
    const onError = vi.fn();
    const state: { scenario: string | undefined } = { scenario: undefined };
    const spy = vi.spyOn(fetcher, 'versions');
    const monitor = new StalenessMonitor({
      cache,
      fetcher,
      getScenarioId: () => state.scenario,
      environment: environment().env,
      onError,
    });
    await monitor.check();
    expect(spy).not.toHaveBeenCalled();
    state.scenario = SCENARIO;
    spy.mockRejectedValueOnce(new Error('offline'));
    await monitor.check();
    expect(onError).toHaveBeenCalledOnce();
    await monitor.check();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('does not start a check while one is running', async () => {
    const { cache, fetcher } = build();
    let release: (() => void) | undefined;
    const spy = vi
      .spyOn(fetcher, 'versions')
      .mockImplementation(
        () => new Promise((resolve) => (release = () => resolve({ model: 1, scenario: 1 }))),
      );
    const monitor = new StalenessMonitor({
      cache,
      fetcher,
      getScenarioId: () => SCENARIO,
      environment: environment().env,
    });
    const first = monitor.check();
    await monitor.check();
    release?.();
    await first;
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
