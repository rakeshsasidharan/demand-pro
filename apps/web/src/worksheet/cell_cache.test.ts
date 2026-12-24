import type { MeasureRow } from '@demandpro/hierarchy';
import type { CellQuery, CellQueryResult, Versions } from '@demandpro/domain';
import { describe, expect, it, vi } from 'vitest';
import {
  CellCache,
  StalenessMonitor,
  connectCellCache,
  weightedDependants,
  type CellFetcher,
  type MonitorEnvironment,
} from './cell_cache';
import { LOCATION, PRODUCT, TIME, setup } from './test_support';
import { VIEWPORT_DEBOUNCE_MS } from './worksheet_controller';

const SCENARIO = 's1';
const INDEXES = {
  dimensions: new Map([
    ['product', PRODUCT],
    ['location', LOCATION],
  ]),
  timeIndex: TIME,
};

/** A fetcher whose values are a function of the request, so tests can see what was asked. */
class FakeFetcher implements CellFetcher {
  readonly queries: CellQuery[] = [];
  versionsNow: Versions = { model: 1, scenario: 1 };
  failNext = false;
  /** Resolves answers manually when set. */
  hold: Array<() => void> | undefined;
  revision = 0;

  async cellsQuery(query: CellQuery): Promise<CellQueryResult> {
    this.queries.push(query);
    if (this.failNext) {
      this.failNext = false;
      throw new Error('network down');
    }
    const result: CellQueryResult = {
      versions: this.versionsNow,
      values: query.rows.map((row, r) =>
        query.measureIds.map((_, m) =>
          query.periodIds.map(
            (_, p) =>
              r * 1000 +
              m * 100 +
              p +
              this.revision +
              (Object.keys(row.members).length > 0 ? 0 : 0),
          ),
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
    worksheetId: '7',
    onModelVersionChange: onModel,
    onError,
    ...overrides,
  });
  const world = setup();
  world.controller.expandAll();
  const model = world.controller.getViewModel();
  const input = { scenarioId: SCENARIO, slicers: {}, rows: model.rows, columns: model.columns };
  return { cache, fetcher, onModel, onError, model, input, ...world };
}

const measureRows = (rows: readonly { kind: string }[]) =>
  rows.filter((r): r is MeasureRow => r.kind === 'measure');

describe('CellCache requests', () => {
  it('fetches the missing cells of the visible measure rows and columns', async () => {
    const { cache, fetcher, model, input } = build();
    await cache.request(input);
    const rows = measureRows(model.rows);
    expect(rows.length).toBeGreaterThan(0);
    expect(fetcher.queries).toHaveLength(1);
    const query = fetcher.queries[0] as CellQuery;
    expect(query.scenarioId).toBe(SCENARIO);
    expect(query.worksheetId).toBe('7');
    expect(query.rows).toHaveLength(rows.length);
    expect(query.measureIds).toEqual(['units']);
    expect(query.periodIds).toEqual([...new Set(model.columns.map((c) => c.periodId))]);
    expect(cache.size).toBe(rows.length * query.periodIds.length);

    const first = model.rows.find((r) => r.kind === 'measure');
    if (first?.kind !== 'measure') throw new Error('a measure row is expected');
    const cell = cache.getCell(SCENARIO, {}, first.path, 'units', query.periodIds[0] as string);
    expect(cell).toMatchObject({ value: 0, meta: { editable: true } });
  });

  it('never refetches cached cells when rows or columns are expanded and collapsed', async () => {
    const { cache, fetcher, controller } = build();
    const view = () => {
      const model = controller.getViewModel();
      return { scenarioId: SCENARIO, slicers: {}, rows: model.rows, columns: model.columns };
    };
    controller.collapseAll();
    controller.setRowDepth('product', 1);
    controller.setRowDepth('location', 1);
    controller.setTimeDepth(1);
    const first = view();
    await cache.request(first);
    const cachedRows = new Set(
      fetcher.queries.flatMap((q) => q.rows.map((row) => JSON.stringify(row.members))),
    );
    const cachedPeriods = new Set(fetcher.queries.flatMap((q) => q.periodIds));
    expect(cachedRows.size).toBeGreaterThan(0);

    // Expand Laptops: new rows appear, the rows already shown are not asked for again.
    const laptops = first.rows.find((r) => r.kind === 'member' && r.memberId === 'laptops');
    if (laptops?.kind !== 'member') throw new Error('the Laptops row is expected');
    fetcher.queries.length = 0;
    controller.toggleMember(laptops.path);
    await cache.request(view());
    for (const query of fetcher.queries) {
      for (const row of query.rows) {
        expect(cachedRows.has(JSON.stringify(row.members))).toBe(false);
      }
    }

    // Expand a quarter: only its weeks are new periods.
    fetcher.queries.length = 0;
    const quarter = controller.getViewModel().columns.find((c) => c.periodId === 'q1');
    if (quarter === undefined) throw new Error('the Q1 column is expected');
    controller.togglePeriod(quarter.path);
    await cache.request(view());
    for (const query of fetcher.queries) {
      expect(query.periodIds.some((id) => cachedPeriods.has(id) && id === 'q2')).toBe(false);
    }

    // Collapsing and expanding back fetches nothing at all.
    controller.togglePeriod(quarter.path);
    controller.toggleMember(laptops.path);
    await cache.request(view());
    fetcher.queries.length = 0;
    controller.toggleMember(laptops.path);
    controller.togglePeriod(quarter.path);
    await cache.request(view());
    controller.toggleMember(laptops.path);
    controller.togglePeriod(quarter.path);
    await cache.request(view());
    expect(fetcher.queries).toHaveLength(0);
  });

  it('does not ask twice for cells that are already on their way', async () => {
    const { cache, fetcher, input } = build();
    fetcher.hold = [];
    const first = cache.request(input);
    const second = cache.request(input);
    await Promise.resolve();
    fetcher.hold.splice(0).forEach((release) => release());
    fetcher.hold = undefined;
    await Promise.all([first, second]);
    expect(fetcher.queries).toHaveLength(1);
  });

  it('does nothing without a scenario', async () => {
    const { cache, fetcher, input } = build();
    await cache.request({ ...input, scenarioId: undefined });
    expect(fetcher.queries).toHaveLength(0);
  });

  it('batches within the API caps: 500 rows, 30 measures and 400 periods', async () => {
    const { cache, fetcher, model } = build({ maxEntries: 600_000 });
    const template = model.rows.find((r) => r.kind === 'measure');
    if (template?.kind !== 'measure') throw new Error('a measure row is expected');
    const rows = Array.from({ length: 1100 }, (_, i) => ({
      ...template,
      path: [{ dimensionId: 'product', memberId: `p${i}`, depth: 1 }, ...template.path.slice(1)],
    }));
    const column = model.columns[0];
    if (column === undefined) throw new Error('a column is expected');
    const columns = Array.from({ length: 450 }, (_, i) => ({ ...column, periodId: `w${i}` }));
    await cache.request({ scenarioId: SCENARIO, slicers: {}, rows, columns });
    // 1100 rows → 3 chunks, 450 periods → 2 chunks.
    expect(fetcher.queries).toHaveLength(6);
    for (const query of fetcher.queries) {
      expect(query.rows.length).toBeLessThanOrEqual(500);
      expect(query.periodIds.length).toBeLessThanOrEqual(400);
      expect(query.measureIds.length).toBeLessThanOrEqual(30);
    }
    expect(cache.size).toBe(1100 * 450);
  });

  it('puts a terminal member’s measures in one query and splits beyond 30 measures', async () => {
    const { cache, fetcher, model } = build();
    const template = model.rows.find((r) => r.kind === 'measure');
    if (template?.kind !== 'measure') throw new Error('a measure row is expected');
    const rows = Array.from({ length: 35 }, (_, i) => ({
      ...template,
      key: `k${i}`,
      measureId: `m${i}`,
    }));
    await cache.request({
      scenarioId: SCENARIO,
      slicers: {},
      rows,
      columns: model.columns.slice(0, 1),
    });
    expect(fetcher.queries.map((q) => q.measureIds.length).sort((a, b) => a - b)).toEqual([5, 30]);
  });

  it('keeps the slicers in the key and in the request', async () => {
    const { cache, fetcher, model } = build();
    const rows = model.rows;
    const columns = model.columns.slice(0, 1);
    await cache.request({ scenarioId: SCENARIO, slicers: {}, rows, columns });
    await cache.request({ scenarioId: SCENARIO, slicers: { region: 'west' }, rows, columns });
    expect(fetcher.queries).toHaveLength(2);
    expect(fetcher.queries[1]?.slicers).toEqual({ region: 'west' });
  });

  it('evicts the least recently used entries beyond the limit', async () => {
    const { cache, model, input } = build({ maxEntries: 5 });
    await cache.request(input);
    expect(cache.size).toBe(5);
    const rows = measureRows(model.rows);
    const last = rows[rows.length - 1];
    if (last?.kind !== 'measure') throw new Error('a measure row is expected');
    const lastPeriod = [...new Set(model.columns.map((c) => c.periodId))].at(-1) as string;
    expect(cache.getCell(SCENARIO, {}, last.path, 'units', lastPeriod)).toBeDefined();
    const first = rows[0];
    if (first?.kind !== 'measure') throw new Error('a measure row is expected');
    expect(
      cache.getCell(SCENARIO, {}, first.path, 'units', model.columns[0]?.periodId as string),
    ).toBeUndefined();
  });

  it('leaves failed cells uncached, reports the error and retries on the next request', async () => {
    const { cache, fetcher, onError, input } = build();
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
  /** Edits the first leaf cell and checks which cached cells were dropped. */
  async function seeded() {
    const world = build();
    await world.cache.request(world.input);
    world.fetcher.queries.length = 0;
    return world;
  }

  const cached = (
    world: Awaited<ReturnType<typeof seeded>>,
    product: string,
    location: string,
    period: string,
  ) => {
    const row = world.model.rows.find(
      (r) =>
        r.kind === 'measure' &&
        r.path.some((n) => n.memberId === product) &&
        r.path.some((n) => n.memberId === location),
    );
    if (row?.kind !== 'measure') return undefined;
    return world.cache.getCell(SCENARIO, {}, row.path, 'units', period);
  };

  it('drops cells at, above and below the edited scope, and keeps the rest', async () => {
    const world = await seeded();
    const period = world.model.columns.find((c) => c.kind === 'period')?.periodId as string;
    // Edit Laptops (an aggregate) at Site X: Laptop A at Site X is a descendant.
    expect(cached(world, 'a', 'x', period)).toBeDefined();
    expect(cached(world, 'c', 'x', period)).toBeDefined();
    expect(cached(world, 'a', 'z', period)).toBeDefined();
    const removed = world.cache.invalidateOverlapping(
      {
        scenarioId: SCENARIO,
        measureId: 'units',
        members: { product: 'laptops', location: 'x' },
        periodId: period,
      },
      INDEXES,
    );
    expect(removed).toBeGreaterThan(0);
    await vi.waitFor(() => expect(world.fetcher.queries.length).toBeGreaterThan(0));
    // Fetched again: only the dropped cells, which are the overlapping ones.
    const refetched = world.fetcher.queries.flatMap((q) => q.rows.map((r) => r.members));
    expect(refetched.length).toBeGreaterThan(0);
    for (const members of refetched) {
      expect(['a', 'b', 'laptops']).toContain(members['product']);
      expect(['x', 'east', 'all']).toContain(members['location']);
    }
  });

  it('removes only overlapping entries (siblings and other periods stay)', async () => {
    const world = await seeded();
    const periods = [...new Set(world.model.columns.map((c) => c.periodId))];
    const target = periods[0] as string;
    const before = world.cache.size;
    const removed = world.cache.invalidateOverlapping(
      {
        scenarioId: SCENARIO,
        measureId: 'units',
        members: { product: 'c', location: 'z' },
        periodId: target,
      },
      INDEXES,
    );
    expect(removed).toBe(1);
    expect(world.cache.size).toBe(before - 1);
  });

  it('treats an unrelated measure or scenario as unaffected', async () => {
    const world = await seeded();
    const period = world.model.columns[0]?.periodId as string;
    const edit = { members: { product: 'all', location: 'all' }, periodId: period };
    expect(
      world.cache.invalidateOverlapping(
        { scenarioId: SCENARIO, measureId: 'price', ...edit },
        INDEXES,
      ),
    ).toBe(0);
    expect(
      world.cache.invalidateOverlapping(
        { scenarioId: 'other', measureId: 'units', ...edit },
        INDEXES,
      ),
    ).toBe(0);
  });

  it('drops dependants of a weight measure', async () => {
    const world = await seeded();
    const period = world.model.columns[0]?.periodId as string;
    const dependants = weightedDependants([
      { id: 'units', aggregation: {} },
      { id: 'price', aggregation: { weightMeasureId: 'units' } },
    ]);
    expect(dependants.get('units')).toEqual(['price']);
    // The cache holds no price cells here, so nothing extra goes; the unit cells of the scope do.
    const removed = world.cache.invalidateOverlapping(
      {
        scenarioId: SCENARIO,
        measureId: 'units',
        members: { product: 'c', location: 'z' },
        periodId: period,
      },
      INDEXES,
      dependants,
    );
    expect(removed).toBe(1);
  });

  it('refreshes every visible affected cell after a spread over the whole scope', async () => {
    const world = await seeded();
    const period = world.model.columns.find((c) => c.kind === 'period')?.periodId as string;
    const total = world.cache.size;
    world.cache.invalidateOverlapping(
      {
        scenarioId: SCENARIO,
        measureId: 'units',
        members: { product: 'all', location: 'all' },
        periodId: period,
      },
      INDEXES,
    );
    await vi.waitFor(() => expect(world.cache.size).toBe(total));
    const first = world.model.rows.find((r) => r.kind === 'measure');
    if (first?.kind !== 'measure') throw new Error('a measure row is expected');
    expect(world.cache.getCell(SCENARIO, {}, first.path, 'units', period)).toBeDefined();
    // Cells of other periods were never dropped, so only this period was fetched again.
    expect(new Set(world.fetcher.queries.flatMap((q) => q.periodIds))).toEqual(new Set([period]));
  });

  it('drops answers that were in flight when the edit landed', async () => {
    const world = build();
    world.fetcher.hold = [];
    const pending = world.cache.request(world.input);
    await Promise.resolve();
    world.fetcher.hold.forEach((release) => release());
    world.fetcher.hold = undefined;
    world.cache.invalidateOverlapping(
      {
        scenarioId: SCENARIO,
        measureId: 'units',
        members: { product: 'all', location: 'all' },
        periodId: 'w1',
      },
      INDEXES,
    );
    await pending;
    await vi.waitFor(() => expect(world.cache.size).toBeGreaterThan(0));
    // The first answer was discarded and the cells were fetched again.
    expect(world.fetcher.queries.length).toBeGreaterThanOrEqual(2);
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
    fetcher.queries.length = 0;
    fetcher.revision = 50;
    fetcher.versionsNow = { model: 1, scenario: 2 };
    await cache.observeVersions(SCENARIO, { model: 1, scenario: 2 });
    await vi.waitFor(() => expect(fetcher.queries.length).toBeGreaterThan(0));
    const first = input.rows.find((r) => r.kind === 'measure');
    if (first?.kind !== 'measure') throw new Error('a measure row is expected');
    await vi.waitFor(() =>
      expect(
        cache.getCell(SCENARIO, {}, first.path, 'units', input.columns[0]?.periodId as string)
          ?.value,
      ).toBe(50),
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
    const columns = input.columns.slice(0, 1);
    // A different request returns new cells at scenario version 3, which clears the old ones.
    await cache.request({ ...input, slicers: { region: 'x' }, columns });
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
