/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string): string =>
  readFileSync(resolve(import.meta.dirname, '../styles', name), 'utf8');
const globals = read('globals.css');
const theme = read('theme.css');

describe('theme files', () => {
  it('theme.css holds only the :root and .dark variable blocks', () => {
    const withoutComments = theme.replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...withoutComments.matchAll(/([^{}]+)\{/g)].map((match) =>
      (match[1] ?? '').trim(),
    );
    expect(selectors).toEqual([':root', '.dark']);
  });

  it('globals.css has no hard-coded colours, so a theme swap re-themes everything', () => {
    expect(globals).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\brgb\(|\bhsl\(|\boklch\(\s*[\d.]/);
  });

  it('defines every app token from the UI spec on top of the theme', () => {
    for (const token of [
      '--dim-1',
      '--dim-5',
      '--cell-override',
      '--cell-hold',
      '--cell-locked-bg',
      '--cell-aggregate-bg',
      '--cell-edited-ring',
      '--row-measure-fg',
    ]) {
      expect(globals).toContain(`${token}:`);
    }
  });
});
