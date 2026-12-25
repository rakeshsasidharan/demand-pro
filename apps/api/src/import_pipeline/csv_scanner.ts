import { parseCsvLine } from '../import/csv';

/**
 * The tuned scanner of design §16.2 for the lines of a values file: one character scan per line
 * that finds the key fields and checks every cell against the import's decimal rule
 * (`-?` up to 12 whole digits, then optionally `.` and up to 6 decimals, after trimming).
 * `Number()` runs only on cells that pass and have more digits than a double holds exactly;
 * shorter ones are an exact integer divided by an exact power of ten, which is the correctly
 * rounded value `Number()` returns, so both give the same bits. Lines with a quote take
 * `parseCsvLine`, as before, and so do cells that need trimming.
 */

/** Whole digits and decimals a cell may have: numeric(18,6). */
export const MAX_WHOLE_DIGITS = 12;
export const MAX_DECIMALS = 6;
/** A decimal with up to this many digits is an integer a double holds exactly. */
const EXACT_DIGITS = 15;

const POWERS_OF_TEN = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000];

const COMMA = 44;
const MINUS = 45;
const DOT = 46;
const ZERO = 48;
const NINE = 57;

/** What a cell holds. `Empty` carries no data (the cell keeps its current value). */
const Cell = { Empty: 0, Number: 1, Invalid: 2 } as const;
type CellKind = (typeof Cell)[keyof typeof Cell];

/** The outcome of checking one cell; `value` is only meaningful when `kind` is `Number`. */
interface CellCheck {
  kind: CellKind;
  value: number;
}

/** Reusable per line: nothing is allocated for a clean unquoted line but its key strings. */
export class ValueLineScanner {
  /** The first `keyCount` fields of the last line, as written (not trimmed). */
  public readonly keys: string[];
  /** The cell values of the last line (`NaN` for an empty cell); filled when `parseValues` is set. */
  public readonly cells: Float64Array;
  /** How many fields the last line has. */
  public fieldCount = 0;
  /** Why the last line could not be split (bad quoting); undefined when it could. */
  public error: string | undefined;
  /** Pass 2 does not read the keys again (the first pass resolved them): set false to skip them. */
  public captureKeys = true;
  /** Index (among the cell columns) of the first invalid cell of the last line, or -1. */
  public badCell = -1;
  /** The trimmed text of that cell. */
  public badText = '';

  private readonly expected: number;
  private readonly check: CellCheck = { kind: Cell.Empty, value: Number.NaN };

  public constructor(
    private readonly keyCount: number,
    cellCount: number,
  ) {
    this.keys = new Array<string>(keyCount).fill('');
    this.cells = new Float64Array(cellCount);
    this.expected = keyCount + cellCount;
  }

  /**
   * Scans one line. Returns false when the line cannot be split (see `error`); otherwise the
   * field count and keys are set, and `badCell` names the first cell that is not a decimal.
   * With `parseValues`, `cells` also receives the values of a line whose cells are all valid.
   */
  public scan(line: string, parseValues: boolean): boolean {
    this.error = undefined;
    this.badCell = -1;
    this.badText = '';
    return line.includes('"')
      ? this.scanQuoted(line, parseValues)
      : this.scanPlain(line, parseValues);
  }

  private scanPlain(line: string, parseValues: boolean): boolean {
    const { keyCount, expected, keys, check } = this;
    const length = line.length;
    let field = 0;
    let start = 0;
    for (let index = 0; index <= length; index += 1) {
      if (index !== length && line.charCodeAt(index) !== COMMA) {
        continue;
      }
      if (field < keyCount) {
        if (this.captureKeys) {
          keys[field] = line.slice(start, index);
        }
      } else if (field < expected) {
        this.checkRange(line, start, index, check);
        this.take(field - keyCount, check, line, start, index, parseValues);
      }
      field += 1;
      start = index + 1;
    }
    this.fieldCount = field;
    return true;
  }

  private scanQuoted(line: string, parseValues: boolean): boolean {
    let fields: string[];
    try {
      fields = parseCsvLine(line);
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.fieldCount = 0;
      return false;
    }
    const { keyCount, expected, keys, check } = this;
    for (let field = 0; field < fields.length && field < expected; field += 1) {
      const text = fields[field] as string;
      if (field < keyCount) {
        keys[field] = text;
        continue;
      }
      const trimmed = text.trim();
      this.checkRange(trimmed, 0, trimmed.length, check);
      this.take(field - keyCount, check, trimmed, 0, trimmed.length, parseValues);
    }
    this.fieldCount = fields.length;
    return true;
  }

  /** Records one checked cell: its value, or the first invalid one. */
  private take(
    cell: number,
    check: CellCheck,
    text: string,
    from: number,
    to: number,
    parseValues: boolean,
  ): void {
    if (check.kind === Cell.Invalid) {
      if (this.badCell === -1) {
        this.badCell = cell;
        this.badText = text.slice(from, to).trim();
      }
    } else if (parseValues) {
      this.cells[cell] = check.kind === Cell.Number ? check.value : Number.NaN;
    }
  }

  /**
   * Checks `text[from, to)` as a cell. Text that fails is checked again after trimming, so a
   * cell with spaces around it passes as it does through `trim()` and the regular expression.
   */
  private checkRange(text: string, from: number, to: number, out: CellCheck): void {
    if (from === to) {
      out.kind = Cell.Empty;
      return;
    }
    if (this.decimal(text, from, to, out)) {
      return;
    }
    const trimmed = text.slice(from, to).trim();
    if (trimmed === '') {
      out.kind = Cell.Empty;
    } else if (trimmed.length === to - from || !this.decimal(trimmed, 0, trimmed.length, out)) {
      out.kind = Cell.Invalid;
    }
  }

  /** The decimal rule on `text[from, to)`; false when the text does not match it. */
  private decimal(text: string, from: number, to: number, out: CellCheck): boolean {
    let index = from;
    let negative = false;
    if (text.charCodeAt(index) === MINUS) {
      negative = true;
      index += 1;
    }
    let digits = 0;
    let integer = 0;
    while (index < to) {
      const code = text.charCodeAt(index);
      if (code < ZERO || code > NINE) {
        break;
      }
      integer = integer * 10 + (code - ZERO);
      digits += 1;
      index += 1;
    }
    if (digits === 0 || digits > MAX_WHOLE_DIGITS) {
      return false;
    }
    let decimals = 0;
    if (index < to && text.charCodeAt(index) === DOT) {
      index += 1;
      while (index < to) {
        const code = text.charCodeAt(index);
        if (code < ZERO || code > NINE) {
          break;
        }
        integer = integer * 10 + (code - ZERO);
        decimals += 1;
        index += 1;
      }
      if (decimals === 0 || decimals > MAX_DECIMALS) {
        return false;
      }
    }
    if (index !== to) {
      return false;
    }
    let value: number;
    if (digits + decimals <= EXACT_DIGITS) {
      value = integer / (POWERS_OF_TEN[decimals] as number);
      if (negative) {
        value = -value;
      }
    } else {
      value = Number(text.slice(from, to));
    }
    out.kind = Cell.Number;
    // Zero has no sign in the database, so "-0" and "0" are the same value.
    out.value = value === 0 ? 0 : value;
    return true;
  }
}

/**
 * The reference the scanner must agree with: `parseCsvLine` and the regular expression of the
 * SQL based import. Kept for the tests and the benchmark; it is not used on the import path.
 */
const DECIMAL = /^-?\d{1,12}(\.\d{1,6})?$/;

export interface ReferenceLine {
  readonly error?: string;
  readonly fieldCount: number;
  readonly keys: readonly string[];
  readonly badCell: number;
  readonly badText: string;
  readonly cells: readonly number[];
}

export function referenceScan(line: string, keyCount: number, cellCount: number): ReferenceLine {
  let fields: string[];
  try {
    fields = parseCsvLine(line);
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      fieldCount: 0,
      keys: [],
      badCell: -1,
      badText: '',
      cells: [],
    };
  }
  const cells: number[] = [];
  let badCell = -1;
  let badText = '';
  for (let cell = 0; cell < cellCount; cell += 1) {
    const field = fields[keyCount + cell];
    if (field === undefined) {
      break;
    }
    const text = field.trim();
    if (text === '') {
      cells.push(Number.NaN);
    } else if (DECIMAL.test(text)) {
      const value = Number(text);
      cells.push(value === 0 ? 0 : value);
    } else {
      cells.push(Number.NaN);
      if (badCell === -1) {
        badCell = cell;
        badText = text;
      }
    }
  }
  return { fieldCount: fields.length, keys: fields.slice(0, keyCount), badCell, badText, cells };
}
