import type { NumberFormat } from '@demandpro/domain';

/** The locale used when the browser offers none that Intl supports. */
export const DEFAULT_LOCALE = 'en-US';
/** Values are stored with this many decimals (`numeric(18,6)`, tech spec D1d). */
const STORED_DECIMALS = 6;

const formatters = new Map<string, Intl.NumberFormat>();

/** One `Intl.NumberFormat` per locale, decimals and grouping, kept for the page's lifetime. */
function formatterFor(locale: string, decimals: number, grouping: boolean): Intl.NumberFormat {
  const key = `${locale}|${decimals}|${grouping}`;
  let formatter = formatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.NumberFormat(locale, {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals,
      useGrouping: grouping,
    });
    formatters.set(key, formatter);
  }
  return formatter;
}

/**
 * The browser's preferred locale when Intl supports it, otherwise {@link DEFAULT_LOCALE}. Call it
 * once per page and pass the result on, so every cell uses the same separators.
 */
export function userLocale(): string {
  const preferred = typeof navigator === 'undefined' ? undefined : navigator.languages?.[0];
  if (preferred === undefined) {
    return DEFAULT_LOCALE;
  }
  try {
    return Intl.NumberFormat.supportedLocalesOf(preferred).length > 0 ? preferred : DEFAULT_LOCALE;
  } catch {
    // A malformed language tag.
    return DEFAULT_LOCALE;
  }
}

/**
 * Formats a stored value with a measure's number format (tech spec §4.2, D1d): fixed decimals,
 * optional thousands separators, prefix and suffix, minus or parentheses for negatives. A null
 * value shows the measure's `nullDisplay`, which is different from a real zero. The decimal and
 * group separators follow `locale`; the units (prefix and suffix) come only from the format,
 * never from the measure's name.
 */
export function formatMeasureValue(
  value: number | null,
  format: NumberFormat,
  locale: string = DEFAULT_LOCALE,
): string {
  if (value === null) {
    return format.nullDisplay;
  }
  const factor = 10 ** format.decimals;
  // Round half away from zero on the stored precision, avoiding -0.
  const rounded = Math.round(Math.abs(value) * factor + Number.EPSILON * factor) / factor;
  const negative = value < 0 && rounded !== 0;
  const digits = formatterFor(locale, format.decimals, format.thousandsSeparator).format(rounded);
  const body = `${format.prefix ?? ''}${digits}${format.suffix ?? ''}`;
  if (!negative) {
    return body;
  }
  return format.negativeStyle === 'parentheses' ? `(${body})` : `-${body}`;
}

export interface NumberSymbols {
  readonly decimal: string;
  readonly group: string;
  readonly minus: string;
}

const symbolCache = new Map<string, NumberSymbols>();

/** The decimal, group and minus symbols of a locale. */
export function numberSymbols(locale: string = DEFAULT_LOCALE): NumberSymbols {
  let symbols = symbolCache.get(locale);
  if (symbols === undefined) {
    const parts = new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      useGrouping: true,
    }).formatToParts(-1_234_567.5);
    const find = (type: string, fallback: string): string =>
      parts.find((part) => part.type === type)?.value ?? fallback;
    symbols = {
      decimal: find('decimal', '.'),
      group: find('group', ','),
      minus: find('minusSign', '-'),
    };
    symbolCache.set(locale, symbols);
  }
  return symbols;
}

export type ParsedInput =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: 'empty' | 'invalid' };

const MINUS_SIGNS = ['-', '\u2212', '\u2012', '\u2013'];
const SPACES = /[\s\u00a0\u202f]/g;

function stripAffix(text: string, affix: string | undefined, side: 'start' | 'end'): string {
  const trimmed = affix?.trim();
  if (trimmed === undefined || trimmed === '') {
    return text;
  }
  if (side === 'start' && text.startsWith(trimmed)) {
    return text.slice(trimmed.length);
  }
  if (side === 'end' && text.endsWith(trimmed)) {
    return text.slice(0, text.length - trimmed.length);
  }
  return text;
}

/**
 * Reads what a user typed into a cell editor, in the separators of `locale`. It accepts the
 * measure's prefix and suffix, a leading minus (or the locale's), parentheses for a negative, and
 * group separators or spaces anywhere in the digits. Anything else, such as `1e3` or `12abc`,
 * is invalid, and so is a decimal part longer than the stored precision.
 */
export function parseMeasureInput(
  text: string,
  format: NumberFormat,
  locale: string = DEFAULT_LOCALE,
): ParsedInput {
  let rest = text.trim();
  if (rest === '') {
    return { ok: false, reason: 'empty' };
  }
  const symbols = numberSymbols(locale);
  let negative = false;
  if (rest.startsWith('(') && rest.endsWith(')')) {
    negative = true;
    rest = rest.slice(1, -1).trim();
  }
  const minuses = [...MINUS_SIGNS, symbols.minus];
  const takeMinus = (): boolean => {
    const minus = minuses.find((candidate) => rest.startsWith(candidate));
    if (minus === undefined) {
      return false;
    }
    rest = rest.slice(minus.length).trim();
    return true;
  };
  // The minus may come before or after the prefix ("-$5" or "$-5"), but not in both places.
  const before = takeMinus();
  rest = stripAffix(rest, format.prefix, 'start').trim();
  const after = takeMinus();
  if (before && after) {
    return { ok: false, reason: 'invalid' };
  }
  negative = negative || before || after;
  rest = stripAffix(rest, format.suffix, 'end').trim();
  // Group separators and spaces are dropped, then the locale's decimal symbol becomes ".".
  const digits = rest
    .replace(SPACES, '')
    .split(symbols.group.replace(SPACES, ''))
    .join('')
    .replace(symbols.decimal, '.');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(digits)) {
    return { ok: false, reason: 'invalid' };
  }
  const fraction = digits.split('.')[1] ?? '';
  if (fraction.length > STORED_DECIMALS) {
    return { ok: false, reason: 'invalid' };
  }
  const value = Number(digits);
  if (!Number.isFinite(value)) {
    return { ok: false, reason: 'invalid' };
  }
  return { ok: true, value: negative && value !== 0 ? -value : value };
}

/**
 * The unformatted text of a value for copying: no grouping, prefix, suffix or parentheses, a
 * point as the decimal separator, and no trailing zeros. Null copies as an empty string. The text
 * is the same in every locale, so a pasted value can be parsed anywhere.
 */
export function rawValueText(value: number | null): string {
  if (value === null) {
    return '';
  }
  const text = value.toFixed(STORED_DECIMALS);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}
