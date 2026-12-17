import type { NumberFormat } from '@demandpro/domain';
import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_LOCALE,
  formatMeasureValue,
  numberSymbols,
  parseMeasureInput,
  rawValueText,
  userLocale,
} from './number_format';

const BASE: NumberFormat = {
  decimals: 0,
  thousandsSeparator: true,
  negativeStyle: 'minus',
  nullDisplay: '—',
};

describe('formatMeasureValue', () => {
  it('groups thousands and rounds to the decimals', () => {
    expect(formatMeasureValue(1234567.891, BASE)).toBe('1,234,568');
    expect(formatMeasureValue(1234567.891, { ...BASE, decimals: 2 })).toBe('1,234,567.89');
    expect(formatMeasureValue(12, { ...BASE, decimals: 3 })).toBe('12.000');
  });

  it('can omit thousands separators', () => {
    expect(formatMeasureValue(1234567, { ...BASE, thousandsSeparator: false })).toBe('1234567');
  });

  it('adds a prefix and a suffix', () => {
    expect(formatMeasureValue(5, { ...BASE, prefix: '$', suffix: ' k' })).toBe('$5 k');
  });

  it('shows negatives with a minus or in parentheses, inside the prefix and suffix', () => {
    expect(formatMeasureValue(-42.5, { ...BASE, decimals: 1, prefix: '$' })).toBe('-$42.5');
    expect(
      formatMeasureValue(-42.5, {
        ...BASE,
        decimals: 1,
        prefix: '$',
        negativeStyle: 'parentheses',
      }),
    ).toBe('($42.5)');
  });

  it('shows null with nullDisplay and zero as a number', () => {
    expect(formatMeasureValue(null, { ...BASE, nullDisplay: 'n/a' })).toBe('n/a');
    expect(formatMeasureValue(0, BASE)).toBe('0');
  });

  it('never shows negative zero', () => {
    expect(formatMeasureValue(-0.4, BASE)).toBe('0');
    expect(formatMeasureValue(-0.004, { ...BASE, decimals: 2, negativeStyle: 'parentheses' })).toBe(
      '0.00',
    );
  });

  it('rounds halves away from zero', () => {
    expect(formatMeasureValue(2.5, BASE)).toBe('3');
    expect(formatMeasureValue(-2.5, BASE)).toBe('-3');
    expect(formatMeasureValue(1.005, { ...BASE, decimals: 2 })).toBe('1.01');
  });
});

describe('formatMeasureValue locales', () => {
  it('uses the separators of the locale', () => {
    const format = { ...BASE, decimals: 2 };
    expect(formatMeasureValue(1234567.5, format, 'de-DE')).toBe('1.234.567,50');
    expect(formatMeasureValue(1234567.5, format, 'en-IN')).toBe('12,34,567.50');
    expect(formatMeasureValue(1234567.5, format, 'fr-FR')).toBe('1\u202f234\u202f567,50');
    expect(formatMeasureValue(-1234.5, { ...format, prefix: '€', suffix: ' k' }, 'de-DE')).toBe(
      '-€1.234,50 k',
    );
  });

  it('shows zero as 0 and keeps null distinct from it in every locale', () => {
    for (const locale of ['en-US', 'de-DE', 'ja-JP']) {
      expect(formatMeasureValue(0, BASE, locale)).toBe('0');
      expect(formatMeasureValue(null, BASE, locale)).toBe('—');
      expect(formatMeasureValue(0, { ...BASE, decimals: 2 }, locale)).toMatch(/^0[.,]00$/);
    }
  });

  it('takes units only from the prefix and suffix, never from a name', () => {
    expect(formatMeasureValue(5, BASE)).toBe('5');
    expect(formatMeasureValue(5, { ...BASE, suffix: ' units' })).toBe('5 units');
  });

  it('reuses one formatter per locale and options', () => {
    const spy = vi.spyOn(Intl, 'NumberFormat');
    const format = { ...BASE, decimals: 4 };
    formatMeasureValue(1, format, 'sv-SE');
    const created = spy.mock.calls.length;
    for (let i = 0; i < 100; i += 1) {
      formatMeasureValue(i, format, 'sv-SE');
    }
    expect(spy.mock.calls.length).toBe(created);
    spy.mockRestore();
  });
});

describe('userLocale', () => {
  it('uses the browser language when Intl supports it, else the default', () => {
    const languages = vi.spyOn(navigator, 'languages', 'get');
    languages.mockReturnValue(['de-DE', 'en-US']);
    expect(userLocale()).toBe('de-DE');
    languages.mockReturnValue(['not a locale']);
    expect(userLocale()).toBe(DEFAULT_LOCALE);
    languages.mockReturnValue([]);
    expect(userLocale()).toBe(DEFAULT_LOCALE);
    languages.mockRestore();
  });
});

describe('numberSymbols', () => {
  it('reads the symbols of a locale', () => {
    expect(numberSymbols('en-US')).toMatchObject({ decimal: '.', group: ',' });
    expect(numberSymbols('de-DE')).toMatchObject({ decimal: ',', group: '.' });
  });
});

describe('parseMeasureInput', () => {
  const ok = (value: number) => ({ ok: true, value });
  const money = { ...BASE, decimals: 2, prefix: '$' };

  it('reads plain numbers, groups and decimals', () => {
    expect(parseMeasureInput('1250', BASE)).toEqual(ok(1250));
    expect(parseMeasureInput(' 1,250.5 ', BASE)).toEqual(ok(1250.5));
    expect(parseMeasureInput('.5', BASE)).toEqual(ok(0.5));
    expect(parseMeasureInput('5.', BASE)).toEqual(ok(5));
    expect(parseMeasureInput('0', BASE)).toEqual(ok(0));
  });

  it('reads the separators of the locale', () => {
    expect(parseMeasureInput('1.234,5', BASE, 'de-DE')).toEqual(ok(1234.5));
    expect(parseMeasureInput('1\u202f234,5', BASE, 'fr-FR')).toEqual(ok(1234.5));
    expect(parseMeasureInput('12,34,567.5', BASE, 'en-IN')).toEqual(ok(1234567.5));
  });

  it('reads negatives with a minus, a typographic minus or parentheses', () => {
    expect(parseMeasureInput('-5', BASE)).toEqual(ok(-5));
    expect(parseMeasureInput('\u22125', BASE)).toEqual(ok(-5));
    expect(parseMeasureInput('(5)', BASE)).toEqual(ok(-5));
    expect(parseMeasureInput('-0', BASE)).toEqual(ok(0));
  });

  it('accepts the prefix and suffix of the format, with the minus on either side', () => {
    expect(parseMeasureInput('$1,250.50', money)).toEqual(ok(1250.5));
    expect(parseMeasureInput('-$5', money)).toEqual(ok(-5));
    expect(parseMeasureInput('$-5', money)).toEqual(ok(-5));
    expect(parseMeasureInput('($5.00)', money)).toEqual(ok(-5));
    expect(parseMeasureInput('12 k', { ...BASE, suffix: ' k' })).toEqual(ok(12));
  });

  it('rejects empty and malformed input', () => {
    expect(parseMeasureInput('   ', BASE)).toEqual({ ok: false, reason: 'empty' });
    for (const text of [
      'abc',
      '12abc',
      '1e3',
      '--5',
      '-$-5',
      '1.2.3',
      '.',
      '-',
      '1,,2x',
      '0.1234567',
    ]) {
      expect(parseMeasureInput(text, BASE), text).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('round-trips formatted values across formats and locales', () => {
    const formats: NumberFormat[] = [
      BASE,
      { ...BASE, decimals: 2 },
      { ...BASE, decimals: 3, thousandsSeparator: false, prefix: '$' },
      { ...BASE, decimals: 1, negativeStyle: 'parentheses', suffix: ' k' },
    ];
    fc.assert(
      fc.property(
        fc.double({ min: -1e9, max: 1e9, noNaN: true }),
        fc.constantFrom(...formats),
        fc.constantFrom('en-US', 'de-DE', 'fr-FR', 'en-IN', 'ja-JP', 'es-ES'),
        (value, format, locale) => {
          const text = formatMeasureValue(value, format, locale);
          const parsed = parseMeasureInput(text, format, locale);
          expect(parsed.ok).toBe(true);
          const factor = 10 ** format.decimals;
          const expected = Math.round(Math.abs(value) * factor + Number.EPSILON * factor) / factor;
          if (parsed.ok) {
            expect(Math.abs(parsed.value)).toBeCloseTo(expected, 6);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('rawValueText', () => {
  it('copies the value without formatting, in every locale', () => {
    expect(rawValueText(1234567.5)).toBe('1234567.5');
    expect(rawValueText(-0.25)).toBe('-0.25');
    expect(rawValueText(12)).toBe('12');
    expect(rawValueText(0)).toBe('0');
    expect(rawValueText(1e-7)).toBe('0');
    expect(rawValueText(123456789012)).toBe('123456789012');
  });

  it('copies null as an empty string, distinct from zero', () => {
    expect(rawValueText(null)).toBe('');
  });

  it('can be parsed back', () => {
    for (const value of [0.000001, 1234.5, -99.999999, 42]) {
      expect(parseMeasureInput(rawValueText(value), { ...BASE, decimals: 6 })).toEqual({
        ok: true,
        value,
      });
    }
  });
});
