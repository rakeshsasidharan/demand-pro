import type { CsvSource } from '../import';
import type { IssueLog } from '../import/report';
import { tableRows } from '../import/table';

export interface IntersectionRow {
  readonly row: number;
  /** One member code per cube dimension, in cube order. */
  readonly codes: readonly string[];
}

/**
 * Reads the intersection rows of a cube: one member code per cube dimension, whatever order the
 * columns come in. `dimensionCodes` is the cube's, in cube order.
 */
export async function readIntersectionRows(
  source: CsvSource,
  dimensionCodes: readonly string[],
  log: IssueLog,
): Promise<IntersectionRow[]> {
  let order: number[] = [];
  const rows: IntersectionRow[] = [];
  for await (const { row, value } of tableRows<string[]>(
    source,
    (columns) => {
      const present = columns.slice(0, dimensionCodes.length);
      const mapped = dimensionCodes.map((code) => present.indexOf(code));
      if (mapped.some((index) => index === -1) || present.length !== dimensionCodes.length) {
        return `expected one column per cube dimension (${dimensionCodes.join(', ')}), found ${present.join(', ')}`;
      }
      order = mapped;
      return undefined;
    },
    () => dimensionCodes.length,
    log,
    (fields) => {
      const codes = order.map((index) => fields[index] ?? '');
      const empty = codes.findIndex((code) => code.trim() === '');
      if (empty !== -1) {
        return { error: `${dimensionCodes[empty] ?? 'member'} is empty` };
      }
      return { value: codes };
    },
  )) {
    rows.push({ row, codes: value });
  }
  return rows;
}
