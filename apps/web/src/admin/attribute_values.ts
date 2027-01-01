import { BLANK_VALUE_CODE } from '@demandpro/domain';
import type { AttributeColumn, MainItems } from './main_items';

/** One line of an attribute's value list, with the main items that use the value. */
export interface ValueRow {
  readonly id: string;
  readonly code: string;
  readonly description: string;
  readonly sortOrder: number;
  /** How many main items have this value. */
  readonly uses: number;
  /** The blank value `-`, which every list has and nobody can edit or delete (D27). */
  readonly blank: boolean;
}

/** The attribute's values in list order, each with the number of main items that use it. */
export function valueRows(mainItems: MainItems, attribute: AttributeColumn): ValueRow[] {
  const uses = new Map<string, number>();
  for (const item of mainItems.items) {
    const valueId = item.values[attribute.id];
    if (valueId !== undefined) {
      uses.set(valueId, (uses.get(valueId) ?? 0) + 1);
    }
  }
  return attribute.values.map((value) => ({
    ...value,
    uses: uses.get(value.id) ?? 0,
    blank: value.code === BLANK_VALUE_CODE,
  }));
}

const quote = (text: string): string =>
  /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;

/**
 * The attribute's value file (tech spec §5): `code,description`, one line per value in list
 * order, without the blank value. The import reads it back unchanged.
 */
export function valuesCsv(attribute: AttributeColumn): string {
  const lines = attribute.values
    .filter((value) => value.code !== BLANK_VALUE_CODE)
    .map((value) => `${quote(value.code)},${quote(value.description)}`);
  return ['code,description', ...lines].join('\n') + '\n';
}

/** A file name for an export, such as `server_family_values.csv`. */
export function valuesFileName(dimensionCode: string, attributeCode: string): string {
  return `${dimensionCode}_${attributeCode}_values.csv`
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_');
}
