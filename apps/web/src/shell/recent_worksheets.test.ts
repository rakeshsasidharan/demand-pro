import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_OPENED_AT,
  MAX_RECENT_WORKSHEETS,
  OPENED_AT_KEY,
  RECENT_WORKSHEETS_KEY,
  readRecentWorksheets,
  readWorksheetOpenedAt,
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

describe('worksheet opening times', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('remembers when each worksheet was last opened', () => {
    recordWorksheetOpened('1', new Date('2026-12-01T09:00:00Z'));
    recordWorksheetOpened('2', new Date('2026-12-02T09:00:00Z'));
    recordWorksheetOpened('1', new Date('2026-12-03T09:00:00Z'));
    expect(readWorksheetOpenedAt()).toEqual({
      '1': '2026-12-03T09:00:00.000Z',
      '2': '2026-12-02T09:00:00.000Z',
    });
    expect(readRecentWorksheets()).toEqual(['1', '2']);
  });

  it('keeps the time of the worksheet that is already first in the recent list', () => {
    recordWorksheetOpened('1', new Date('2026-12-01T09:00:00Z'));
    recordWorksheetOpened('1', new Date('2026-12-05T09:00:00Z'));
    expect(readWorksheetOpenedAt()['1']).toBe('2026-12-05T09:00:00.000Z');
  });

  it('keeps times for the newest worksheets only', () => {
    for (let id = 0; id < MAX_OPENED_AT + 5; id += 1) {
      recordWorksheetOpened(String(id), new Date(Date.UTC(2026, 0, 1, 0, 0, id)));
    }
    const times = readWorksheetOpenedAt();
    expect(Object.keys(times)).toHaveLength(MAX_OPENED_AT);
    expect(times['0']).toBeUndefined();
    expect(times[String(MAX_OPENED_AT + 4)]).toBeDefined();
  });

  it('ignores unreadable stored values', () => {
    window.localStorage.setItem(OPENED_AT_KEY, 'nonsense');
    expect(readWorksheetOpenedAt()).toEqual({});
    window.localStorage.setItem(OPENED_AT_KEY, '[1,2]');
    expect(readWorksheetOpenedAt()).toEqual({});
    window.localStorage.setItem(
      OPENED_AT_KEY,
      JSON.stringify({ '1': '2026-12-01T09:00:00.000Z', '2': 5, '3': 'not a date' }),
    );
    expect(readWorksheetOpenedAt()).toEqual({ '1': '2026-12-01T09:00:00.000Z' });
  });
});
