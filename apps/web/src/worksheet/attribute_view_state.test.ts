import { TIME_AXIS_ID, createRowExpansion, toggleRow } from '@demandpro/hierarchy';
import { describe, expect, it } from 'vitest';
import {
  defaultAttributeViewState,
  parseAttributeViewState,
  serializeAttributeViewState,
  type AttributeViewState,
} from './attribute_view_state';
import { attributeViewStateKey } from './storage';

const defaults = defaultAttributeViewState({ rowDepth: 1, timeDepth: 1 }, 1);

describe('attribute view state (D8)', () => {
  it('starts from the worksheet default view with no filter', () => {
    expect(defaults.rowExpansion).toEqual(createRowExpansion(1));
    expect(defaults.timeExpansion.globalDepth[TIME_AXIS_ID]).toBe(2);
    expect(defaults).toMatchObject({ filter: undefined, sort: 'order', showTotals: false });
  });

  it('round-trips the expansion, filter, sort and scenario', () => {
    const state: AttributeViewState = {
      ...defaults,
      scenarioId: '3',
      rowExpansion: toggleRow(createRowExpansion(2), [{ attributeId: 'family', valueId: 'turin' }]),
      filter: { text: 'alt', values: new Map([['vendor', new Set(['beta', 'altos'])]]) },
      sort: 'label',
      showTotals: true,
    };
    const restored = parseAttributeViewState(serializeAttributeViewState(state), defaults, 4);
    expect(restored).toEqual(state);
  });

  it('gives equal text for equal states, whatever the order of values', () => {
    const a = { ...defaults, filter: { values: new Map([['v', new Set(['2', '1'])]]) } };
    const b = { ...defaults, filter: { values: new Map([['v', new Set(['1', '2'])]]) } };
    expect(serializeAttributeViewState(a)).toBe(serializeAttributeViewState(b));
  });

  it('falls back to the defaults on unreadable text, and clamps the row depth', () => {
    expect(parseAttributeViewState(null, defaults, 4)).toBe(defaults);
    expect(parseAttributeViewState('not json', defaults, 4)).toBe(defaults);
    expect(parseAttributeViewState('{"version":1}', defaults, 4)).toBe(defaults);
    const deep = serializeAttributeViewState({ ...defaults, rowExpansion: createRowExpansion(9) });
    expect(parseAttributeViewState(deep, defaults, 4).rowExpansion.globalDepth).toBe(4);
    const badTime = JSON.stringify({ ...JSON.parse(deep), timeExpansion: 'x' });
    expect(parseAttributeViewState(badTime, defaults, 4).timeExpansion).toBe(
      defaults.timeExpansion,
    );
  });

  it('keys the saved state by the worksheet and its row attributes in order', () => {
    const rows = [
      { dimensionId: 'server', attributeId: 'family' },
      { dimensionId: 'server', attributeId: 'vendor' },
    ];
    const key = attributeViewStateKey('9', rows);
    expect(key).toMatch(/^demandpro:worksheet-view:v2:9:/);
    expect(attributeViewStateKey('9', [...rows])).toBe(key);
    expect(attributeViewStateKey('9', [...rows].reverse())).not.toBe(key);
    expect(attributeViewStateKey('8', rows)).not.toBe(key);
  });
});
