import { TIME_AXIS_ID, isExpanded } from '@demandpro/hierarchy';
import { describe, expect, it } from 'vitest';
import { createMemoryStorage, viewStateKey, type ViewStateStorage } from './storage';
import { PRODUCT, WORKSHEET } from './test_support';
import { defaultViewState, parseViewState, serializeViewState } from './view_state';
import { createWorksheetStore } from './worksheet_store';

const defaults = defaultViewState(WORKSHEET.defaultView, 1);
const KEY = viewStateKey(WORKSHEET.id);

function create(storage?: ViewStateStorage) {
  return createWorksheetStore({ worksheetId: WORKSHEET.id, defaults, storage });
}

describe('worksheet store', () => {
  it('starts from the worksheet default view', () => {
    const state = create().getState();
    expect(state.rowExpansion.globalDepth).toEqual({ product: 1, location: 1 });
    // Time depth counts from the hidden root, so 1 visible level is depth 2.
    expect(state.timeExpansion.globalDepth).toEqual({ [TIME_AXIS_ID]: 2 });
    expect(state.slicers).toEqual({});
    expect(state.showTotals).toBe(false);
    expect(state.scenarioId).toBeUndefined();
  });

  it('applies view commands', () => {
    const store = create();
    store.getState().setScenario('3');
    store.getState().setSlicer('location', 'east');
    store.getState().setFilter('product', { text: 'lap' });
    store.getState().setSort('product', { by: 'name', direction: 'desc' });
    store.getState().setShowTotals(true);
    store.getState().setRowDepth('product', 2);
    expect(store.getState()).toMatchObject({
      scenarioId: '3',
      slicers: { location: 'east' },
      filters: { product: { text: 'lap' } },
      sort: { product: { by: 'name', direction: 'desc' } },
      showTotals: true,
    });
    expect(store.getState().rowExpansion.globalDepth.product).toBe(2);

    store.getState().setSlicer('location', undefined);
    store.getState().setFilter('product', undefined);
    store.getState().setSort('product', undefined);
    expect(store.getState()).toMatchObject({ slicers: {}, filters: {}, sort: {} });
  });

  it('keeps path overrides when toggling and clears them with a depth (D4)', () => {
    const store = create();
    const laptops = [{ dimensionId: 'product', memberId: 'laptops', depth: 1 }] as const;
    expect(isExpanded(store.getState().rowExpansion, laptops)).toBe(false);
    store.getState().toggleRow(laptops);
    expect(isExpanded(store.getState().rowExpansion, laptops)).toBe(true);
    store.getState().setRowDepth('product', 1);
    expect(isExpanded(store.getState().rowExpansion, laptops)).toBe(false);
  });

  it('expands and collapses everything, and resets', () => {
    const store = create();
    store.getState().expandAllRows(new Map([['product', PRODUCT]]), ['product']);
    expect(store.getState().rowExpansion.globalDepth.product).toBeGreaterThan(1);
    store.getState().collapseAllRows(['product']);
    expect(store.getState().rowExpansion.globalDepth.product).toBe(0);
    store.getState().setShowTotals(true);
    store.getState().reset();
    expect(store.getState().showTotals).toBe(false);
    expect(store.getState().rowExpansion.globalDepth.product).toBe(1);
  });
});

describe('worksheet store filters', () => {
  it('clears the filters of every dimension at once', () => {
    const store = create(createMemoryStorage());
    store.getState().setFilter('product', { memberIds: ['laptops'] });
    store.getState().setFilter('location', { text: 'site' });
    store.getState().clearFilters();
    expect(store.getState().filters).toEqual({});
  });
});

describe('view state persistence', () => {
  it('survives a reload', () => {
    const storage = createMemoryStorage();
    const first = create(storage);
    first.getState().setScenario('3');
    first.getState().setSlicer('location', 'east');
    first.getState().setShowTotals(true);
    first.getState().setSort('product', { by: { attribute: 'brand' } });
    first.getState().setFilter('product', { text: 'lap', attributes: { brand: 'Acme' } });
    first.getState().setFilter('location', { memberIds: ['east', 'x'] });
    first.getState().toggleRow([{ dimensionId: 'product', memberId: 'laptops', depth: 1 }]);
    first.getState().setRowDepth('location', 2);

    const second = create(storage);
    const a = first.getState();
    const b = second.getState();
    expect(b.scenarioId).toBe('3');
    expect(b.slicers).toEqual({ location: 'east' });
    expect(b.showTotals).toBe(true);
    expect(b.sort).toEqual(a.sort);
    expect(b.filters).toEqual(a.filters);
    expect(b.rowExpansion.globalDepth).toEqual(a.rowExpansion.globalDepth);
    expect([...b.rowExpansion.overrides]).toEqual([...a.rowExpansion.overrides]);
  });

  it('keeps each worksheet separate', () => {
    const storage = createMemoryStorage();
    create(storage).getState().setShowTotals(true);
    const other = createWorksheetStore({ worksheetId: '8', defaults, storage });
    expect(other.getState().showTotals).toBe(false);
  });

  it('does not write when nothing changed', () => {
    let writes = 0;
    const storage: ViewStateStorage = {
      ...createMemoryStorage(),
      setItem: () => void (writes += 1),
    };
    const store = create(storage);
    store.getState().setShowTotals(false);
    expect(writes).toBe(0);
    store.getState().setShowTotals(true);
    expect(writes).toBe(1);
  });

  it.each([
    ['missing', null],
    ['not JSON', '{oops'],
    [
      'an unknown version',
      JSON.stringify({ ...JSON.parse(serializeViewState(defaults)), version: 9 }),
    ],
    ['the wrong shape', JSON.stringify({ version: 1, showTotals: 'yes' })],
    ['an array', '[]'],
    ['null', 'null'],
  ])('falls back to the defaults when storage is %s', (_name, saved) => {
    const storage = createMemoryStorage(saved === null ? {} : { [KEY]: saved });
    const state = create(storage).getState();
    expect(state.showTotals).toBe(false);
    expect(state.rowExpansion.globalDepth).toEqual({ product: 1, location: 1 });
  });

  it('falls back to default expansion alone when only an expansion is corrupt', () => {
    const saved = JSON.parse(serializeViewState({ ...defaults, showTotals: true }));
    saved.rowExpansion = { version: 1, globalDepth: { product: -4 }, overrides: [] };
    const state = parseViewState(JSON.stringify(saved), defaults);
    expect(state.showTotals).toBe(true);
    expect(state.rowExpansion).toBe(defaults.rowExpansion);
  });

  it('keeps working when storage throws on read or write', () => {
    const broken: ViewStateStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
    };
    const store = create(broken);
    expect(store.getState().showTotals).toBe(false);
    expect(() => store.getState().setShowTotals(true)).not.toThrow();
    expect(store.getState().showTotals).toBe(true);
  });

  it('works without any storage', () => {
    const store = create(undefined);
    store.getState().setShowTotals(true);
    expect(store.getState().showTotals).toBe(true);
  });
});
