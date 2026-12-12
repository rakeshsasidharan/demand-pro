import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_RECENT_WORKSHEETS,
  RECENT_WORKSHEETS_KEY,
  readRecentWorksheets,
  recordWorksheetOpened,
} from './recent_worksheets';

describe('recent worksheets', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('starts empty', () => {
    expect(readRecentWorksheets()).toEqual([]);
  });

  it('puts the latest opened worksheet first and moves repeats to the front', () => {
    recordWorksheetOpened('1');
    recordWorksheetOpened('2');
    recordWorksheetOpened('3');
    recordWorksheetOpened('1');
    expect(readRecentWorksheets()).toEqual(['1', '3', '2']);
  });

  it('keeps at most 8', () => {
    for (let id = 1; id <= 12; id += 1) {
      recordWorksheetOpened(String(id));
    }
    const recent = readRecentWorksheets();
    expect(recent).toHaveLength(MAX_RECENT_WORKSHEETS);
    expect(recent[0]).toBe('12');
    expect(recent.at(-1)).toBe('5');
  });

  it('ignores unreadable stored values', () => {
    window.localStorage.setItem(RECENT_WORKSHEETS_KEY, '{"not":"a list"}');
    expect(readRecentWorksheets()).toEqual([]);
    window.localStorage.setItem(RECENT_WORKSHEETS_KEY, 'nonsense');
    expect(readRecentWorksheets()).toEqual([]);
    window.localStorage.setItem(RECENT_WORKSHEETS_KEY, JSON.stringify(['4', 4, '', '4', '5']));
    expect(readRecentWorksheets()).toEqual(['4', '5']);
  });
});
