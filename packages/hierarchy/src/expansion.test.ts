import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  TIME_AXIS_ID,
  buildDimensionIndex,
  collapseAll,
  createExpansion,
  deserializeExpansion,
  expandAll,
  isExpanded,
  pathKey,
  reveal,
  serializeExpansion,
  setGlobalDepth,
  toggle,
  type DimensionIndex,
  type NodePath,
} from './index';
import { compactTree, LOCATION_TREE, PRODUCT_TREE } from './fixtures';

const product = buildDimensionIndex(compactTree(PRODUCT_TREE));
const location = buildDimensionIndex(compactTree(LOCATION_TREE));
const indexes = new Map<string, DimensionIndex>([
  ['product', product],
  ['location', location],
]);

function node(dimensionId: string, memberId: string) {
  const index = indexes.get(dimensionId) as DimensionIndex;
  const member = index.idToIndex.get(memberId) as number;
  return { dimensionId, memberId, depth: index.depth[member] as number };
}
const p = (id: string): NodePath => [node('product', id)];
const nested = (productId: string, locationId: string): NodePath => [
  node('product', productId),
  node('location', locationId),
];

describe('isExpanded and global depth', () => {
  it('expands nodes above the global depth and collapses the rest', () => {
    const state = createExpansion({ product: 2 });
    expect(isExpanded(state, p('all'))).toBe(true); // depth 0
    expect(isExpanded(state, p('laptops'))).toBe(true); // depth 1
    expect(isExpanded(state, p('a'))).toBe(false); // depth 2
  });

  it('treats a dimension without a depth as fully collapsed', () => {
    expect(isExpanded(createExpansion(), p('all'))).toBe(false);
  });

  it('shows only the root when globalDepth is 0 and expands the root at 1', () => {
    expect(isExpanded(createExpansion({ product: 0 }), p('all'))).toBe(false);
    expect(isExpanded(createExpansion({ product: 1 }), p('all'))).toBe(true);
    expect(isExpanded(createExpansion({ product: 1 }), p('laptops'))).toBe(false);
  });

  it('validates depths', () => {
    expect(() => createExpansion({ product: -1 })).toThrow(RangeError);
    expect(() => setGlobalDepth(createExpansion(), 'product', 1.5)).toThrow(RangeError);
  });

  it('requires a non-empty path', () => {
    expect(() => isExpanded(createExpansion(), [])).toThrow(/at least one node/);
  });
});

describe('toggle', () => {
  it('lets a node above the global depth be collapsed individually (D4)', () => {
    const state = toggle(createExpansion({ product: 3 }), p('laptops'));
    expect(isExpanded(state, p('laptops'))).toBe(false);
    expect(isExpanded(state, p('desktops'))).toBe(true);
    expect(state.overrides.get('product:laptops')).toBe('collapsed');
  });

  it('lets a node below the global depth be expanded individually', () => {
    const state = toggle(createExpansion({ product: 1 }), p('laptops'));
    expect(isExpanded(state, p('laptops'))).toBe(true);
    expect(state.overrides.get('product:laptops')).toBe('expanded');
  });

  it('removes the override when toggling back to the default', () => {
    const once = toggle(createExpansion({ product: 1 }), p('laptops'));
    const twice = toggle(once, p('laptops'));
    expect(twice.overrides.size).toBe(0);
    expect(isExpanded(twice, p('laptops'))).toBe(false);
  });

  it('keys overrides by path so the same member under another parent is unaffected', () => {
    const base = createExpansion({ product: 0, location: 1 });
    const state = toggle(base, nested('laptops', 'west'));
    expect(isExpanded(state, nested('laptops', 'west'))).toBe(true);
    expect(isExpanded(state, nested('desktops', 'west'))).toBe(false);
    expect([...state.overrides.keys()]).toEqual(['product:laptops/location:west']);
  });
});

describe('setGlobalDepth (D4 precedence)', () => {
  it('clears overrides of that dimension only', () => {
    let state = createExpansion({ product: 1, location: 1 });
    state = toggle(state, p('laptops'));
    state = toggle(state, nested('laptops', 'west'));
    state = toggle(state, [node('location', 'east')]);
    const next = setGlobalDepth(state, 'location', 2);
    expect([...next.overrides.keys()]).toEqual(['product:laptops']);
    expect(next.globalDepth).toEqual({ product: 1, location: 2 });
    expect(isExpanded(next, p('laptops'))).toBe(true);
  });

  it('applies the new default to previously overridden nodes', () => {
    let state = toggle(createExpansion({ product: 3 }), p('laptops')); // collapsed override
    state = setGlobalDepth(state, 'product', 3);
    expect(isExpanded(state, p('laptops'))).toBe(true);
  });
});

describe('expandAll and collapseAll', () => {
  it('expands every level of all dimensions and clears overrides', () => {
    const state = expandAll(toggle(createExpansion({ product: 3 }), p('laptops')), indexes);
    expect(state.globalDepth).toEqual({ product: 3, location: 3 });
    expect(state.overrides.size).toBe(0);
    expect(isExpanded(state, p('a'))).toBe(true);
  });

  it('expands only the named dimensions', () => {
    const state = expandAll(createExpansion(), indexes, ['location']);
    expect(state.globalDepth).toEqual({ location: 3 });
  });

  it('rejects unknown dimensions', () => {
    expect(() => expandAll(createExpansion(), indexes, ['nope'])).toThrow(/unknown dimension/);
  });

  it('collapses everything to the roots', () => {
    const state = collapseAll(
      toggle(createExpansion({ product: 3, location: 2 }), nested('laptops', 'west')),
    );
    expect(state.globalDepth).toEqual({ product: 0, location: 0 });
    expect(state.overrides.size).toBe(0);
  });

  it('collapses selected dimensions and leaves the others', () => {
    const state = collapseAll(createExpansion({ product: 3, location: 2 }), ['product']);
    expect(state.globalDepth).toEqual({ product: 0, location: 2 });
  });

  it('also resets dimensions that only have overrides', () => {
    const state = collapseAll(toggle(createExpansion(), p('laptops')));
    expect(state.overrides.size).toBe(0);
    expect(state.globalDepth).toEqual({ product: 0 });
  });
});

describe('reveal', () => {
  it('expands every ancestor of a deep node', () => {
    const state = reveal(createExpansion({ product: 0 }), p('a'), indexes);
    expect(isExpanded(state, p('all'))).toBe(true);
    expect(isExpanded(state, p('laptops'))).toBe(true);
    expect(isExpanded(state, p('a'))).toBe(false);
    expect(isExpanded(state, p('desktops'))).toBe(false);
  });

  it('leaves already expanded ancestors untouched and returns the same state', () => {
    const state = createExpansion({ product: 2 });
    expect(reveal(state, p('a'), indexes)).toBe(state);
  });

  it('reveals a root without changing anything', () => {
    const state = createExpansion();
    expect(reveal(state, p('all'), indexes)).toBe(state);
  });

  it('reveals inside a nested path and keeps outer nodes terminal', () => {
    const state = reveal(
      createExpansion({ product: 2, location: 0 }),
      nested('laptops', 'x'),
      indexes,
    );
    // Product: laptops must be collapsed so Location nests under it.
    expect(isExpanded(state, p('laptops'))).toBe(false);
    // Location ancestors of X under the Laptops path are expanded.
    expect(isExpanded(state, nested('laptops', 'all'))).toBe(true);
    expect(isExpanded(state, nested('laptops', 'west'))).toBe(true);
    // Another outer node's location tree is unaffected.
    expect(isExpanded(state, nested('desktops', 'all'))).toBe(false);
  });

  it('reveals ancestors of the outer node too', () => {
    const state = reveal(createExpansion(), nested('a', 'x'), indexes);
    expect(isExpanded(state, p('all'))).toBe(true);
    expect(isExpanded(state, p('laptops'))).toBe(true);
    expect(isExpanded(state, p('a'))).toBe(false);
    expect(isExpanded(state, nested('a', 'west'))).toBe(true);
  });

  it('does not collapse a leaf outer node', () => {
    const state = reveal(createExpansion(), nested('acc', 'x'), indexes);
    expect(state.overrides.has('product:acc')).toBe(false);
  });

  it('rejects members that are not in the index', () => {
    expect(() =>
      reveal(createExpansion(), [{ dimensionId: 'product', memberId: 'ghost', depth: 0 }], indexes),
    ).toThrow(/not found/);
  });
});

describe('immutability', () => {
  it('returns new objects and never mutates the input state', () => {
    const state = createExpansion({ product: 1 });
    const before = JSON.stringify(serializeExpansion(state));
    const toggled = toggle(state, p('laptops'));
    const deeper = setGlobalDepth(state, 'product', 2);
    expect(toggled).not.toBe(state);
    expect(deeper).not.toBe(state);
    expect(JSON.stringify(serializeExpansion(state))).toBe(before);
    expect(state.overrides.size).toBe(0);
  });

  it('freezes states', () => {
    const state = toggle(createExpansion({ product: 1 }), p('laptops'));
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state.globalDepth)).toBe(true);
    expect(() => {
      (state.globalDepth as Record<string, number>)['product'] = 5;
    }).toThrow(TypeError);
  });

  it('does not share the override map with its predecessor', () => {
    const a = toggle(createExpansion(), p('laptops'));
    const b = toggle(a, p('desktops'));
    expect(a.overrides.size).toBe(1);
    expect(b.overrides.size).toBe(2);
  });
});

describe('path keys', () => {
  it('joins dimension:member segments with slashes', () => {
    expect(pathKey(nested('laptops', 'west'))).toBe('product:laptops/location:west');
  });

  it('escapes separators in ids so keys cannot collide', () => {
    const tricky: NodePath = [{ dimensionId: 'd:1', memberId: 'a/b:c%', depth: 0 }];
    expect(pathKey(tricky)).toBe('d%3A1:a%2Fb%3Ac%25');
    const a: NodePath = [{ dimensionId: 'x', memberId: 'a/y:b', depth: 0 }];
    const b: NodePath = [
      { dimensionId: 'x', memberId: 'a', depth: 0 },
      { dimensionId: 'y', memberId: 'b', depth: 0 },
    ];
    expect(pathKey(a)).not.toBe(pathKey(b));
  });

  it('clears overrides by dimension even when ids contain separators', () => {
    const odd: NodePath = [{ dimensionId: 'we:ird/dim', memberId: 'm/1', depth: 0 }];
    let state = toggle(createExpansion({ 'we:ird/dim': 0 }), odd);
    expect(state.overrides.size).toBe(1);
    state = setGlobalDepth(state, 'we:ird/dim', 1);
    expect(state.overrides.size).toBe(0);
  });
});

describe('time axis', () => {
  it('uses the same structure with a single dimension', () => {
    const year = { dimensionId: TIME_AXIS_ID, memberId: 'Y2026', depth: 0 };
    const quarter = { dimensionId: TIME_AXIS_ID, memberId: 'Y2026-Q1', depth: 1 };
    let state = createExpansion({ [TIME_AXIS_ID]: 1 });
    expect(isExpanded(state, [year])).toBe(true);
    expect(isExpanded(state, [quarter])).toBe(false);
    state = toggle(state, [quarter]);
    expect(isExpanded(state, [quarter])).toBe(true);
  });
});

describe('serialisation', () => {
  it('round-trips through JSON', () => {
    let state = createExpansion({ product: 2, location: 1 });
    state = toggle(state, p('laptops'));
    state = toggle(state, nested('desktops', 'west'));
    const wire = JSON.parse(JSON.stringify(serializeExpansion(state)));
    const restored = deserializeExpansion(wire);
    expect(restored).toBeDefined();
    expect(restored?.globalDepth).toEqual(state.globalDepth);
    expect(new Map(restored?.overrides)).toEqual(new Map(state.overrides));
    expect(serializeExpansion(restored!)).toEqual(serializeExpansion(state));
  });

  it('produces deterministic output regardless of override order', () => {
    const a = toggle(toggle(createExpansion({ product: 3 }), p('laptops')), p('desktops'));
    const b = toggle(toggle(createExpansion({ product: 3 }), p('desktops')), p('laptops'));
    expect(JSON.stringify(serializeExpansion(a))).toBe(JSON.stringify(serializeExpansion(b)));
  });

  it('returns undefined for invalid or foreign data', () => {
    expect(deserializeExpansion(null)).toBeUndefined();
    expect(deserializeExpansion('x')).toBeUndefined();
    expect(deserializeExpansion({ version: 2, globalDepth: {}, overrides: [] })).toBeUndefined();
    expect(
      deserializeExpansion({ version: 1, globalDepth: { a: -1 }, overrides: [] }),
    ).toBeUndefined();
    expect(
      deserializeExpansion({ version: 1, globalDepth: {}, overrides: [['k', 'open']] }),
    ).toBeUndefined();
    expect(deserializeExpansion({ version: 1, globalDepth: {} })).toBeUndefined();
  });

  it('round-trips arbitrary states (property)', () => {
    const entry = fc.tuple(fc.string(), fc.constantFrom('expanded' as const, 'collapsed' as const));
    fc.assert(
      fc.property(
        fc
          .dictionary(fc.string({ minLength: 1 }), fc.nat(10), { maxKeys: 5 })
          .filter((d) => !('__proto__' in d)),
        fc.array(entry, { maxLength: 8 }),
        (globalDepth, overrides) => {
          const unique = [...new Map(overrides).entries()];
          const raw = { version: 1, globalDepth, overrides: unique };
          const state = deserializeExpansion(JSON.parse(JSON.stringify(raw)));
          expect(state).toBeDefined();
          const again = deserializeExpansion(
            JSON.parse(JSON.stringify(serializeExpansion(state!))),
          );
          expect(serializeExpansion(again!)).toEqual(serializeExpansion(state!));
        },
      ),
      { numRuns: 100 },
    );
  });
});
