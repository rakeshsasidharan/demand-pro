import { describe, expect, it } from 'vitest';
import { readSidebarCookie } from './sidebar_cookie';

describe('readSidebarCookie', () => {
  it('opens the sidebar when there is no saved state', () => {
    expect(readSidebarCookie('')).toBe(true);
    expect(readSidebarCookie('theme=dark')).toBe(true);
  });

  it('follows the saved state among other cookies', () => {
    expect(readSidebarCookie('theme=dark; sidebar_state=false; lang=en')).toBe(false);
    expect(readSidebarCookie('sidebar_state=true')).toBe(true);
  });

  it('ignores cookies whose names only start with sidebar_state', () => {
    expect(readSidebarCookie('sidebar_state_old=false')).toBe(true);
  });

  it('reads the document cookie by default', () => {
    document.cookie = 'sidebar_state=false; path=/';
    expect(readSidebarCookie()).toBe(false);
    document.cookie = 'sidebar_state=; path=/; max-age=0';
    expect(readSidebarCookie()).toBe(true);
  });
});
