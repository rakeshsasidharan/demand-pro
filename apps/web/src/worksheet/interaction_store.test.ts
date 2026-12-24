import { describe, expect, it } from 'vitest';
import { TREE_COLUMN_KEY, createInteractionStore } from './interaction_store';

const CELL = { rowKey: 'product:a#units', columnKey: 't:q1' };
const TREE = { rowKey: 'product:a', columnKey: TREE_COLUMN_KEY };

describe('interaction store focus', () => {
  it('selects a value cell it focuses', () => {
    const store = createInteractionStore();
    store.getState().focusCell(CELL);
    expect(store.getState().focus).toEqual(CELL);
    expect(store.getState().selection).toEqual({ anchor: CELL, focus: CELL });
  });

  it('focuses a tree cell without a cell selection, ending an edit', () => {
    const store = createInteractionStore();
    store.getState().selectCell(CELL);
    store.getState().startEdit(CELL, '1');
    store.getState().focusCell(TREE);
    expect(store.getState().focus).toEqual(TREE);
    expect(store.getState().selection).toBeUndefined();
    expect(store.getState().edit).toBeUndefined();
  });

  it('moves the focus to a revealed row only when asked to', () => {
    const store = createInteractionStore();
    store.getState().selectCell(CELL);
    store.getState().revealRow('product:b', false);
    expect(store.getState().focus).toEqual(CELL);
    expect(store.getState().revealed).toEqual({ rowKey: 'product:b', focus: false, seq: 1 });
    store.getState().revealRow('product:b', true);
    expect(store.getState().focus).toEqual({ rowKey: 'product:b', columnKey: TREE_COLUMN_KEY });
    expect(store.getState().selection).toBeUndefined();
    expect(store.getState().revealed?.seq).toBe(2);
  });
});
