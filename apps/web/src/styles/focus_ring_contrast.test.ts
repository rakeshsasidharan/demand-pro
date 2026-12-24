import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The grid's focus ring must reach a contrast of at least 3:1 against every background a
 * focusable cell can have (tech spec §10.8, WCAG 2.2 SC 1.4.11), in both themes. The ring is
 * `--ring`, drawn inset on the cell, so it sits on the cell's own background.
 */
const THEME = readFileSync(resolve(import.meta.dirname, 'theme.css'), 'utf8');

/** Linear-light sRGB channels of an `oklch(L C h)` colour. */
function oklchToLinearSrgb(value: string): [number, number, number] {
  const match = /oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*\)/.exec(value);
  if (match === null) {
    throw new Error(`not an oklch() colour: ${value}`);
  }
  const [lightness, chroma, hue] = match.slice(1).map(Number) as [number, number, number];
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (channel: number) => Math.min(1, Math.max(0, channel));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

const encode = (channel: number) =>
  channel <= 0.0031308 ? 12.92 * channel : 1.055 * channel ** (1 / 2.4) - 0.055;
const decode = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

/** Gamma-encoded sRGB, the space the browser composites translucent backgrounds in. */
type Srgb = [number, number, number];

const srgbOf = (value: string): Srgb => oklchToLinearSrgb(value).map(encode) as Srgb;

/** `color` at `alpha` over `base`, as `color-mix(in oklch, color X%, transparent)` paints. */
const over = (color: Srgb, alpha: number, base: Srgb): Srgb =>
  color.map((channel, i) => channel * alpha + (base[i] as number) * (1 - alpha)) as Srgb;

const luminance = (color: Srgb) => {
  const [r, g, b] = color.map(decode) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (first: Srgb, second: Srgb) => {
  const [light, dark] = [luminance(first), luminance(second)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
};

/** The custom properties of one theme block (`:root` or `.dark`). */
function tokens(selector: string): Record<string, string> {
  const start = THEME.indexOf(`${selector} {`);
  if (start < 0) {
    throw new Error(`theme block ${selector} not found`);
  }
  const block = THEME.slice(start, THEME.indexOf('}', start));
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2]?.trim()]),
  ) as Record<string, string>;
}

describe('focus ring contrast', () => {
  for (const [theme, selector] of [
    ['light', ':root'],
    ['dark', '.dark'],
  ] as const) {
    it(`is at least 3:1 against every cell background in the ${theme} theme`, () => {
      const values = tokens(selector);
      const read = (name: string) => {
        const value = values[name];
        if (value === undefined) throw new Error(`--${name} is missing from ${selector}`);
        return srgbOf(value);
      };
      const ring = read('ring');
      const background = read('background');
      const muted = read('muted');
      // The cell backgrounds of the grid (globals.css): plain, selected or highlighted, locked
      // (muted at 60%) and aggregate (muted at 35%).
      const backgrounds: Record<string, Srgb> = {
        background,
        accent: read('accent'),
        locked: over(muted, 0.6, background),
        aggregate: over(muted, 0.35, background),
      };
      for (const [name, color] of Object.entries(backgrounds)) {
        expect(contrast(ring, color), `ring on ${name}`).toBeGreaterThanOrEqual(3);
      }
    });
  }

  it('measures contrast as WCAG defines it', () => {
    expect(contrast(srgbOf('oklch(1 0 0)'), srgbOf('oklch(0 0 0)'))).toBeCloseTo(21, 1);
    expect(contrast(srgbOf('oklch(0.5 0 0)'), srgbOf('oklch(0.5 0 0)'))).toBeCloseTo(1, 5);
  });
});
