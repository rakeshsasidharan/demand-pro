import { describe, expect, it } from 'vitest';
import { buildDimensionIndex, buildIntersectionIndex } from './index';
import { compactTree, type TreeSpec } from './fixtures';

/**
 * Performance budgets from tech spec §12. These are timing assertions, so
 * they only run when DEMANDPRO_BENCH=1 (the nightly job and `pnpm test:bench`),
 * not in the per-PR run where shared runners make timing flaky.
 */
declare const process: { env: Record<string, string | undefined> };
declare const performance: { now(): number };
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

describe('index build scaling (always on)', () => {
  it('builds a 5k-leaf index and answers a lookup', () => {
    const index = buildDimensionIndex(compactTree(bigTree(5_000)));
    expect(index.leafCount).toBe(5_000);
    expect(index.leafHi[0]).toBe(5_000);
  });
});
