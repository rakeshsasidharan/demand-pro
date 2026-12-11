import type { NumberFormat } from '@demandpro/domain';
import { describe, expect, it } from 'vitest';
import { formatMeasureValue } from './number_format';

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
