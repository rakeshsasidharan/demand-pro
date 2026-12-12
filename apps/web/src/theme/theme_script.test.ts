import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import html from '../../index.html?raw';
import { THEME_STORAGE_KEY } from './use_theme';

const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

function runScript(): void {
  new Function(script)();
}

function mockSystemDark(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches })),
  );
}

describe('index.html theme script', () => {
  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.className = '';
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exists and uses the same storage key as the hook', () => {
    expect(script).toContain(`'${THEME_STORAGE_KEY}'`);
  });

  it('sets .dark from a stored dark choice, whatever the system says', () => {
    mockSystemDark(false);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'dark');
    runScript();
    expect(document.documentElement).toHaveClass('dark');
  });

  it('leaves the page light for a stored light choice, whatever the system says', () => {
    mockSystemDark(true);
    window.localStorage.setItem(THEME_STORAGE_KEY, 'light');
    runScript();
    expect(document.documentElement).not.toHaveClass('dark');
  });

  it('follows the system when nothing is stored or the choice is System', () => {
    mockSystemDark(true);
    runScript();
    expect(document.documentElement).toHaveClass('dark');
    document.documentElement.className = '';
    window.localStorage.setItem(THEME_STORAGE_KEY, 'system');
    runScript();
    expect(document.documentElement).toHaveClass('dark');
  });

  it('does not throw when storage is blocked', () => {
    mockSystemDark(true);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(runScript).not.toThrow();
    vi.restoreAllMocks();
  });
});
