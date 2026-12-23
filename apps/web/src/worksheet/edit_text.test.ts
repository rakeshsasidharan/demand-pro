import { describe, expect, it } from 'vitest';
import { formatEditText, parseEditText } from './edit_text';

describe('parseEditText', () => {
  it.each([
    ['1250', 1250],
    ['  12.5 ', 12.5],
    ['.5', 0.5],
    ['5.', 5],
    ['-3', -3],
    ['\u22123', -3],
    ['+7', 7],
    ['(40)', -40],
    ['1,250.75', 1250.75],
    ['0', 0],
    ['-0', 0],
  ])('reads %j as %d in en-US', (text, value) => {
    expect(parseEditText(text, 'en-US')).toEqual({ ok: true, value });
  });

  it('reads an empty text as a cleared cell', () => {
    expect(parseEditText('   ', 'en-US')).toEqual({ ok: true, value: null });
  });

  it('uses the locale separators', () => {
    expect(parseEditText('1.250,75', 'de-DE')).toEqual({ ok: true, value: 1250.75 });
    expect(parseEditText('12,5', 'de-DE')).toEqual({ ok: true, value: 12.5 });
    expect(parseEditText('1\u202f250,5', 'fr-FR')).toEqual({ ok: true, value: 1250.5 });
  });

  it.each(['abc', '1.2.3', '12e3', '--4', '1,2,x', '$5', '(5', '.', 'Infinity'])(
    'rejects %j with a message',
    (text) => {
      const result = parseEditText(text, 'en-US');
      expect(result.ok).toBe(false);
      expect(result.ok ? '' : result.message).toMatch(/^Enter a/);
    },
  );

  it('rejects numbers too large to store', () => {
    expect(parseEditText('9'.repeat(400), 'en-US')).toEqual({
      ok: false,
      message: 'Enter a smaller number',
    });
  });
});

describe('formatEditText', () => {
  it('shows plain digits without grouping and drops trailing zeros', () => {
    expect(formatEditText(1250.5, 'en-US')).toBe('1250.5');
    expect(formatEditText(1000000, 'en-US')).toBe('1000000');
    expect(formatEditText(-3, 'en-US')).toBe('-3');
    expect(formatEditText(0.1 + 0.2, 'en-US')).toBe('0.3');
  });

  it('uses the locale decimal separator and parses back unchanged', () => {
    const text = formatEditText(1250.75, 'de-DE');
    expect(text).toBe('1250,75');
    expect(parseEditText(text, 'de-DE')).toEqual({ ok: true, value: 1250.75 });
  });

  it('shows nothing for a null value', () => {
    expect(formatEditText(null, 'en-US')).toBe('');
  });
});
