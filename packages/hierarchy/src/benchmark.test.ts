import { recordResult } from '@demandpro/bench';
import { describe, expect, it } from 'vitest';
import {
  buildAttributeDimensionIndex,
  buildDimensionIndex,
  buildIntersectionIndex,
  createExpansion,
  createAttributeRowProjector,
  createRowProjector,
  buildRowTuples,
  expandAll,
  expandAllRows,
  projectAttributeRows,
  projectRows,
  resolveRowAxes,
  toggle,
  toggleRow,
  type AttributeMembersInput,
} from './index';
import { compactTree, type TreeSpec } from './fixtures';

/**
 * Performance budgets from tech spec §12. These are timing assertions, so
 * they only run when DEMANDPRO_BENCH=1 (the nightly job and `pnpm test:bench`),
 * not in the per-PR run where shared runners make timing flaky.
 */
declare const process: { env: Record<string, string | undefined> };
declare const performance: { now(): number };
declare const btoa: (data: string) => string;
declare const console: { log(...values: unknown[]): void };
const bench = process.env['DEMANDPRO_BENCH'] === '1' ? describe : describe.skip;

/** Three-level tree with `leaves` leaves: root → groups of 100 → leaves. */
function bigTree(leaves: number): TreeSpec {
  const spec: [string, string | undefined, number][] = [['root', undefined, 0]];
  const groups = Math.ceil(leaves / 100);
  for (let g = 0; g < groups; g++) spec.push([`g${g}`, 'root', g]);
  for (let i = 0; i < leaves; i++) spec.push([`l${i}`, `g${Math.floor(i / 100)}`, i]);
  return spec;
}

bench('benchmark: index build at scale', () => {
  const payload = compactTree(bigTree(50_000));

  it('builds a 50k-leaf dimension index in under 100 ms', () => {
    buildDimensionIndex(payload); // warm up
    const start = performance.now();
    const index = buildDimensionIndex(payload);
    const elapsed = performance.now() - start;
    expect(index.leafCount).toBe(50_000);
    expect(elapsed).toBeLessThan(100);
  });

  it('builds a 50k-intersection two-dimension index in under 100 ms', () => {
    const products = buildDimensionIndex(payload);
    const locations = buildDimensionIndex(compactTree(bigTree(1_000)));
    const positions = new Int32Array(100_000);
    for (let i = 0; i < 50_000; i++) {
      positions[i * 2] = i;
      positions[i * 2 + 1] = (i * 7) % 1_000;
    }
    const dimensions = new Map([
      ['p', products],
      ['l', locations],
    ]);
    const input = {
      cubes: [{ cubeId: 'c', dimensionIds: ['p', 'l'], positions }],
      dimensions,
      rowDimensionIds: ['p', 'l'],
    };
    buildIntersectionIndex(input);
    const start = performance.now();
    const index = buildIntersectionIndex(input);
    expect(performance.now() - start).toBeLessThan(100);
    expect(index.count).toBe(50_000);
  });
});

bench('benchmark: row projection at scale', () => {
  /** Best of several runs: shared runners add one-sided noise, never speed. */
  const best = (runs: number, fn: () => void): number => {
    let fastest = Infinity;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      fn();
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };

  function scenario() {
    const products = buildDimensionIndex(compactTree(bigTree(10_000)));
    const locations = buildDimensionIndex(compactTree(bigTree(100)));
    const dimensions = new Map([
      ['p', products],
      ['l', locations],
    ]);
    // 5 locations per product: 10k × 5 = 50k intersections.
    const positions = new Int32Array(100_000);
    for (let i = 0; i < 50_000; i++) {
      positions[i * 2] = Math.floor(i / 5);
      positions[i * 2 + 1] = (Math.floor(i / 5) * 3 + (i % 5) * 17) % 100;
    }
    const intersections = buildIntersectionIndex({
      cubes: [{ cubeId: 'c', dimensionIds: ['p', 'l'], positions }],
      dimensions,
      rowDimensionIds: ['p', 'l'],
    });
    const measures = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`,
      displayOrder: i,
      dimensionIds: ['p', 'l'],
    }));
    const input = {
      dimensions,
      rowDimensionIds: ['p', 'l'],
      intersections,
      expansion: expandAll(createExpansion(), dimensions),
      measures,
    };
    return { input, dimensions };
  }

  it('projects a fully expanded 50k-intersection, two-dimension layout within 75 ms', () => {
    const { input } = scenario();
    const rows = projectRows(input); // warm up
    expect(rows.length).toBeGreaterThan(300_000);
    const elapsed = best(5, () => projectRows(input));
    recordResult('row_projection', elapsed, `${rows.length} rows, best of 5`);
    expect(elapsed).toBeLessThanOrEqual(75);
  });

  it('updates a single toggle on that layout within one frame (16 ms)', () => {
    const { input } = scenario();
    const project = createRowProjector();
    const rows = project(input);
    const target = rows.find((row) => row.kind === 'member' && row.depth === 1 && row.hasChildren);
    if (target?.kind !== 'member') throw new Error('expected an expandable product group');
    const collapsed = { ...input, expansion: toggle(input.expansion, target.path) };
    project(collapsed); // warm up
    let state = collapsed;
    const elapsed = best(5, () => {
      state = { ...state, expansion: toggle(state.expansion, target.path) };
      project(state);
    });
    expect(project(input).length).toBe(rows.length);
    expect(elapsed).toBeLessThanOrEqual(16);
  });
});

describe('index build scaling (always on)', () => {
  it('builds a 5k-leaf index and answers a lookup', () => {
    const index = buildDimensionIndex(compactTree(bigTree(5_000)));
    expect(index.leafCount).toBe(5_000);
    expect(index.leafHi[0]).toBe(5_000);
  });
});

bench('benchmark: attribute row projection (tech spec §9.3, §12)', () => {
  /** Best of several runs: shared runners add one-sided noise, never speed. */
  const best = (runs: number, fn: () => void): number => {
    let fastest = Infinity;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      fn();
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  };

  /** A dimension with `items` main items and attributes of the given cardinalities. */
  function payload(id: string, items: number, cardinalities: number[]): AttributeMembersInput {
    const attributes = cardinalities.map((count, a) => {
      const column = new Int32Array(items);
      for (let item = 0; item < items; item += 1) {
        // Coarse attributes group runs of items, the way families and vendors do.
        column[item] = Math.floor((item * count) / items) % count;
      }
      const bytes = new Uint8Array(column.buffer.slice(0));
      let binary = '';
      for (const byte of bytes) binary += String.fromCharCode(byte);
      return {
        id: `${id}.a${a}`,
        code: `A${a}`,
        name: `Attribute ${a}`,
        valueIndex: btoa(binary),
        values: {
          ids: Array.from({ length: count }, (_, v) => `${id}.a${a}.v${v}`),
          codes: Array.from({ length: count }, (_, v) => `V${v}`),
          descriptions: Array.from({ length: count }, (_, v) => `Value ${v}`),
          sortOrder: Array.from({ length: count }, (_, v) => v),
        },
      };
    });
    return {
      dimensionId: id,
      mainItem: { attributeId: `${id}.main`, name: 'Item' },
      ids: Array.from({ length: items }, (_, i) => `${id}.i${i}`),
      codes: Array.from({ length: items }, (_, i) => `C${i}`),
      names: Array.from({ length: items }, (_, i) => `Item ${i}`),
      sortOrder: Array.from({ length: items }, (_, i) => i),
      attributes,
    };
  }

  function scenario() {
    // 5,000 products with 7 attributes and 10 locations with 2: 50,000 intersections, and ten
    // row attributes (7 + the product main item + 2 location attributes).
    const dimensions = new Map([
      ['p', buildAttributeDimensionIndex(payload('p', 5_000, [4, 12, 40, 120, 400, 1200, 2500]))],
      ['l', buildAttributeDimensionIndex(payload('l', 10, [2, 5]))],
    ]);
    const axes = resolveRowAxes(
      [
        { dimensionId: 'p', attributeId: 'p.a0' },
        { dimensionId: 'p', attributeId: 'p.a1' },
        { dimensionId: 'l', attributeId: 'l.a0' },
        { dimensionId: 'p', attributeId: 'p.a2' },
        { dimensionId: 'p', attributeId: 'p.a3' },
        { dimensionId: 'l', attributeId: 'l.a1' },
        { dimensionId: 'p', attributeId: 'p.a4' },
        { dimensionId: 'p', attributeId: 'p.a5' },
        { dimensionId: 'p', attributeId: 'p.a6' },
        { dimensionId: 'p', attributeId: 'p.main' },
      ],
      dimensions,
    );
    const positions = new Int32Array(100_000);
    for (let i = 0; i < 50_000; i++) {
      positions[i * 2] = Math.floor(i / 10);
      positions[i * 2 + 1] = i % 10;
    }
    const cubes = [{ dimensionIds: ['p', 'l'], positions }];
    const measures = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`,
      displayOrder: i,
      dimensionIds: ['p', 'l'],
    }));
    return { dimensions, axes, cubes, measures };
  }

  it('builds the tuples of 50k intersections with 10 row attributes in under 200 ms', () => {
    const { dimensions, axes, cubes } = scenario();
    buildRowTuples(cubes, axes, dimensions); // warm up
    const elapsed = best(3, () => buildRowTuples(cubes, axes, dimensions));
    console.log(`attribute row tuples: ${elapsed.toFixed(1)} ms`);
    expect(elapsed).toBeLessThan(200);
  });

  it('projects a fully expanded 50k-intersection layout with 10 row attributes within 75 ms', () => {
    const { dimensions, axes, cubes, measures } = scenario();
    const tuples = buildRowTuples(cubes, axes, dimensions);
    const input = { tuples, axes, expansion: expandAllRows(10), measures };
    const rows = projectAttributeRows(input); // warm up
    expect(rows.length).toBeGreaterThan(100_000);
    const elapsed = best(5, () => projectAttributeRows(input));
    recordResult(
      'row_projection',
      elapsed,
      `${rows.length} attribute rows, 10 row attributes, best of 5`,
    );
    console.log(
      `attribute row projection: ${String(rows.length)} rows in ${elapsed.toFixed(1)} ms`,
    );
    expect(elapsed).toBeLessThanOrEqual(75);
  });

  it('updates a single toggle on that layout within one frame (16 ms)', () => {
    const { dimensions, axes, cubes, measures } = scenario();
    const tuples = buildRowTuples(cubes, axes, dimensions);
    const input = { tuples, axes, expansion: expandAllRows(10), measures };
    const project = createAttributeRowProjector();
    const rows = project(input);
    const target = rows.find((row) => row.kind === 'group' && row.level === 3 && row.hasChildren);
    if (target?.kind !== 'group') throw new Error('expected an expandable group at level 3');
    let state = { ...input, expansion: toggleRow(input.expansion, target.path) };
    project(state); // warm up
    const elapsed = best(5, () => {
      state = { ...state, expansion: toggleRow(state.expansion, target.path) };
      project(state);
    });
    console.log(`attribute row toggle: ${elapsed.toFixed(1)} ms`);
    expect(project(input)).toEqual(projectAttributeRows(input));
    expect(elapsed).toBeLessThanOrEqual(16);
  });
});
