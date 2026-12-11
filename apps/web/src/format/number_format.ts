import type { NumberFormat } from '@demandpro/domain';

/**
 * Formats a stored value with a measure's number format (tech spec §4.2, D1d): fixed decimals,
 * optional thousands separators, prefix and suffix, minus or parentheses for negatives. A null
 * value shows the measure's `nullDisplay`, which is different from a real zero.
 */
export function formatMeasureValue(value: number | null, format: NumberFormat): string {
  if (value === null) {
    return format.nullDisplay;
  }
  const factor = 10 ** format.decimals;
  // Round half away from zero on the stored precision, avoiding -0.
  const rounded = Math.round(Math.abs(value) * factor + Number.EPSILON * factor) / factor;
  const negative = value < 0 && rounded !== 0;
  const fixed = rounded.toFixed(format.decimals);
  const [whole = '0', fraction] = fixed.split('.');
  const grouped = format.thousandsSeparator ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : whole;
  const body = `${format.prefix ?? ''}${grouped}${fraction === undefined ? '' : `.${fraction}`}${format.suffix ?? ''}`;
  if (!negative) {
    return body;
  }
  return format.negativeStyle === 'parentheses' ? `(${body})` : `-${body}`;
}
