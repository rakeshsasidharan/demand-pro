import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import {
  CompactMembersSchema,
  decodeIntersections,
  encodeIntersections,
  encodeMembers,
} from '@demandpro/domain';
import { describe, expect, it } from 'vitest';

const BUDGET_BYTES = 2 * 1024 * 1024;

/** A 50k-intersection model: 5,000 products in 50 categories × 10 locations in 2 regions. */
function buildFixture() {
  const products = [
    { id: '1', code: 'ALL', name: 'All', levelIndex: 0, sortOrder: 0, isLeaf: false },
  ] as Array<{
    id: string;
    code: string;
    name: string;
    parentId?: string;
    levelIndex: number;
    sortOrder: number;
    isLeaf: boolean;
    attributes?: Record<string, string>;
  }>;
  for (let c = 0; c < 50; c++) {
    products.push({
      id: String(100 + c),
      code: `CAT-${c}`,
      name: `Category ${c}`,
      parentId: '1',
      levelIndex: 1,
      sortOrder: c,
      isLeaf: false,
    });
  }
  for (let p = 0; p < 5000; p++) {
    products.push({
      id: String(1000 + p),
      code: `SKU-${String(p).padStart(5, '0')}`,
      name: `Product ${p} ${['Classic', 'Plus', 'Mini', 'Max'][p % 4]}`,
      parentId: String(100 + (p % 50)),
      levelIndex: 2,
      sortOrder: p,
      isLeaf: true,
      attributes: { brand: `Brand ${p % 37}`, pack: `${(p % 6) + 1}-pack` },
    });
  }
  return products;
}

describe('compact payload size (tech spec §8.2)', () => {
  it('keeps metadata for the 50k-intersection fixture within 2 MB compressed', () => {
    const members = encodeMembers(buildFixture());
    expect(CompactMembersSchema.safeParse(members).success).toBe(true);

    // 5,000 products × 10 locations = 50,000 intersections of stride 2 (leaf positions).
    const stride = 2;
    const positions = new Int32Array(50_000 * stride);
    for (let i = 0; i < 50_000; i++) {
      positions[i * stride] = Math.floor(i / 10);
      positions[i * stride + 1] = i % 10;
    }
    const intersections = encodeIntersections(positions, stride);
    expect(decodeIntersections(intersections)).toEqual(positions);

    const body = Buffer.from(JSON.stringify({ members, intersections }));
    const gzip = gzipSync(body).length;
    const brotli = brotliCompressSync(body, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
    }).length;
    expect(gzip).toBeLessThanOrEqual(BUDGET_BYTES);
    expect(brotli).toBeLessThanOrEqual(BUDGET_BYTES);
  });
});
