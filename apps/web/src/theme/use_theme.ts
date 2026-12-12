import { useCallback, useSyncExternalStore } from 'react';

export type ThemeChoice = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

/** Must match the key read by the inline script in `index.html`. */
export const THEME_STORAGE_KEY = 'demandpro-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

const listeners = new Set<() => void>();

function isChoice(value: unknown): value is ThemeChoice {
  return value === 'light' || value === 'dark' || value === 'system';
}

export function readStoredChoice(): ThemeChoice {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isChoice(stored) ? stored : 'system';
  } catch {
    // Storage can be blocked (private mode); the theme then follows the system.
    return 'system';
  }
}

function systemPrefersDark(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches;
}

export function resolveTheme(choice: ThemeChoice): ResolvedTheme {
  if (choice === 'system') {
    return systemPrefersDark() ? 'dark' : 'light';
  }
  return choice;
}

/** Puts the `.dark` class on `<html>` to match the choice. */
export function applyTheme(choice: ThemeChoice): ResolvedTheme {
  const resolved = resolveTheme(choice);
  const root = document.documentElement;
  root.classList.toggle('dark', resolved === 'dark');
  root.style.colorScheme = resolved;
  return resolved;
}

export function setThemeChoice(choice: ThemeChoice): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, choice);
  } catch {
    // The choice still applies for this page view.
  }
  applyTheme(choice);
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const media = typeof window.matchMedia === 'function' ? window.matchMedia(DARK_QUERY) : undefined;
  const onSystemChange = () => {
    if (readStoredChoice() === 'system') {
      applyTheme('system');
      listener();
    }
  };
  media?.addEventListener('change', onSystemChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === THEME_STORAGE_KEY) {
      applyTheme(readStoredChoice());
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    media?.removeEventListener('change', onSystemChange);
    window.removeEventListener('storage', onStorage);
  };
}

export interface ThemeState {
  /** What the user picked: Light, Dark or System. */
  choice: ThemeChoice;
  /** What is showing right now. */
  resolved: ResolvedTheme;
  setChoice: (choice: ThemeChoice) => void;
}

/** Theme choice for the user menu (#103). The choice persists in `localStorage`. */
export function useTheme(): ThemeState {
  const choice = useSyncExternalStore(subscribe, readStoredChoice, () => 'system' as const);
  const resolved = useSyncExternalStore(
    subscribe,
    () => resolveTheme(readStoredChoice()),
    () => 'light' as const,
  );
  const setChoice = useCallback((next: ThemeChoice) => setThemeChoice(next), []);
  return { choice, resolved, setChoice };
}
