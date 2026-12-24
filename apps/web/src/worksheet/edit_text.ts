import { DEFAULT_LOCALE } from '../format/number_format';

export type ParsedEditText =
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false; readonly message: string };

interface Separators {
  readonly decimal: string;
  readonly group: string;
}

const separatorCache = new Map<string, Separators>();

function separatorsOf(locale: string): Separators {
  let separators = separatorCache.get(locale);
  if (separators === undefined) {
    const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
    separators = {
      decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
      group: parts.find((part) => part.type === 'group')?.value ?? ',',
    };
    separatorCache.set(locale, separators);
  }
  return separators;
}

/** Whitespace of every kind that a locale uses as a group separator, or that a user types. */
const SPACES = /[\s\u00a0\u202f]/g;

/**
 * Reads what the user typed into a cell (tech spec §10.4). It accepts the locale's decimal and
 * group separators, a leading minus or plus, and accounting parentheses for a negative. An empty
 * text is `null`: the cell is cleared (the server accepts that on a single leaf only). Anything
 * else is rejected with a message the editor shows next to the cell.
 */
export function parseEditText(text: string, locale: string = DEFAULT_LOCALE): ParsedEditText {
  const { decimal, group } = separatorsOf(locale);
  let body = text.replace(SPACES, '');
  if (body === '') {
    return { ok: true, value: null };
  }
  let negative = false;
  if (body.startsWith('(') && body.endsWith(')')) {
    negative = true;
    body = body.slice(1, -1);
  }
  if (body.startsWith('-') || body.startsWith('\u2212')) {
    negative = !negative;
    body = body.slice(1);
  } else if (body.startsWith('+')) {
    body = body.slice(1);
  }
  // A group separator that is also written as a space was removed above already.
  const groupSeparator = group.replace(SPACES, '');
  if (groupSeparator !== '') {
    body = body.split(groupSeparator).join('');
  }
  if (decimal !== '.') {
    body = body.split(decimal).join('.');
  }
  if (!/^(\d+\.?\d*|\.\d+)$/.test(body)) {
    return { ok: false, message: 'Enter a number, for example 1250 or 12.5' };
  }
  const value = Number(body);
  if (!Number.isFinite(value)) {
    return { ok: false, message: 'Enter a smaller number' };
  }
  return { ok: true, value: negative && value !== 0 ? -value : value };
}

/**
 * The text an editor starts with for a stored value: plain digits with the locale's decimal
 * separator and no grouping, so that it can be changed in place and parsed back unchanged.
 */
export function formatEditText(value: number | null, locale: string = DEFAULT_LOCALE): string {
  if (value === null) {
    return '';
  }
  const { decimal } = separatorsOf(locale);
  // At most the stored precision (D1d); trailing zeros are dropped.
  const text = String(Number(value.toFixed(6)));
  return decimal === '.' ? text : text.replace('.', decimal);
}
