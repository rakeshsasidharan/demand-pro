import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_STORAGE_KEY, useTheme } from './use_theme';

interface FakeMedia {
  matches: boolean;
  listeners: Set<() => void>;
}

function mockSystemDark(initial: boolean): FakeMedia {
  const media: FakeMedia = { matches: initial, listeners: new Set() };
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({
      get matches() {
        return media.matches;
      },
      addEventListener: (_: string, listener: () => void) => media.listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => media.listeners.delete(listener),
    })),
  );
  return media;
}

describe('useTheme', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.className = '';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults to System and follows prefers-color-scheme', () => {
    mockSystemDark(true);
    const { result } = renderHook(() => useTheme());
    expect(result.current.choice).toBe('system');
    expect(result.current.resolved).toBe('dark');
  });

  it('reads the stored choice', () => {
    mockSystemDark(true);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    const { result } = renderHook(() => useTheme());
    expect(result.current.choice).toBe('light');
    expect(result.current.resolved).toBe('light');
  });

  it('ignores an unknown stored value', () => {
    mockSystemDark(false);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'neon');
    const { result } = renderHook(() => useTheme());
    expect(result.current.choice).toBe('system');
  });

  it('stores the choice and puts the class on <html>', () => {
    mockSystemDark(false);
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setChoice('dark'));
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(document.documentElement).toHaveClass('dark');
    expect(result.current.resolved).toBe('dark');
    act(() => result.current.setChoice('light'));
    expect(document.documentElement).not.toHaveClass('dark');
    expect(result.current.choice).toBe('light');
  });

  it('re-applies System when the operating system theme changes', () => {
    const media = mockSystemDark(false);
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setChoice('system'));
    expect(document.documentElement).not.toHaveClass('dark');
    act(() => {
      media.matches = true;
      media.listeners.forEach((listener) => listener());
    });
    expect(document.documentElement).toHaveClass('dark');
    expect(result.current.resolved).toBe('dark');
  });

  it('does not follow the system once the user picked a theme', () => {
    const media = mockSystemDark(false);
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setChoice('light'));
    act(() => {
      media.matches = true;
      media.listeners.forEach((listener) => listener());
    });
    expect(document.documentElement).not.toHaveClass('dark');
  });
});
