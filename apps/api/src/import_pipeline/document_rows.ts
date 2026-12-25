import type { AttributeValue } from '@demandpro/domain';
import { LEVELS_HEADER, MEMBERS_HEADER, type CsvSource } from '../import';
import type { IssueLog } from '../import/report';
import { exactHeader, parseInteger, tableRows } from '../import/table';

/** The depth of a level is at most this (the SQL schema's limit). */
export const MAX_DEPTH = 9;
const SORT_ORDER_LIMIT = 2_147_483_647;

export interface LevelRow {
  /** The line number in the file (the header is line 1). */
  readonly row: number;
  readonly dimension: string;
  readonly depth: number;
  readonly name: string;
}

export interface MemberRow {
  readonly row: number;
  readonly dimension: string;
  readonly code: string;
  readonly name: string;
  readonly parent: string | null;
  readonly depth: number;
  readonly sortOrder: number;
  /** The scalar attributes of the member; undefined when the cell was empty. */
  readonly attributes: Readonly<Record<string, AttributeValue>> | undefined;
}

export interface IntersectionRow {
  readonly row: number;
  /** One member code per cube dimension, in cube order. */
  readonly codes: readonly string[];
}

function parseAttributes(
  text: string,
): { value: Readonly<Record<string, AttributeValue>> | undefined } | { error: string } {
  if (text.trim() === '') {
    return { value: undefined };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: 'attributes must be a JSON object' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'attributes must be a JSON object' };
  }
  const attributes: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(parsed)) {
    const scalar = value === null || ['string', 'number', 'boolean'].includes(typeof value);
    if (!scalar) {
      return { error: `attribute "${key}" must be a string, number, boolean or null` };
    }
    attributes[key] = value as AttributeValue;
  }
  return { value: attributes };
}

/** Reads the level rows, logging the lines that are malformed as the SQL based import does. */
export async function readLevelRows(source: CsvSource, log: IssueLog): Promise<LevelRow[]> {
  const rows: LevelRow[] = [];
  for await (const { row, value } of tableRows<Omit<LevelRow, 'row'>>(
    source,
    exactHeader(LEVELS_HEADER),
    () => LEVELS_HEADER.length,
    log,
    (fields) => {
      const [dimension = '', depthText = '', name = ''] = fields;
      if (dimension.trim() === '') {
        return { error: 'dimension_code is empty' };
      }
      const depth = parseInteger(depthText, 0, MAX_DEPTH);
      if (depth === undefined) {
        return { error: `depth must be a whole number from 0 to ${MAX_DEPTH}` };
      }
      if (name.trim() === '') {
        return { error: 'name is empty' };
      }
      return { value: { dimension, depth, name } };
    },
  )) {
    rows.push({ row, ...value });
  }
  return rows;
}

/** Reads the member rows, logging the lines that are malformed as the SQL based import does. */
export async function readMemberRows(source: CsvSource, log: IssueLog): Promise<MemberRow[]> {
  const rows: MemberRow[] = [];
  for await (const { row, value } of tableRows<Omit<MemberRow, 'row'>>(
    source,
    exactHeader(MEMBERS_HEADER),
    () => MEMBERS_HEADER.length,
    log,
    (fields) => {
      const [dimension = '', code = '', name = '', parent = '', depthText = '', sortText = ''] =
        fields;
      const attributesText = fields[6] ?? '';
      if (dimension.trim() === '') {
        return { error: 'dimension_code is empty' };
      }
      if (code.trim() === '') {
        return { error: 'code is empty' };
      }
      if (name.trim() === '') {
        return { error: 'name is empty' };
      }
      const depth = parseInteger(depthText, 0, MAX_DEPTH);
      if (depth === undefined) {
        return { error: `depth must be a whole number from 0 to ${MAX_DEPTH}` };
      }
      const sortOrder = sortText === '' ? 0 : parseInteger(sortText, 0, SORT_ORDER_LIMIT);
      if (sortOrder === undefined) {
        return { error: 'sort_order must be a whole number' };
      }
      const attributes = parseAttributes(attributesText);
      if ('error' in attributes) {
        return { error: attributes.error };
      }
      return {
        value: {
          dimension,
          code,
          name,
          parent: parent === '' ? null : parent,
          depth,
          sortOrder,
          attributes: attributes.value,
        },
      };
    },
  )) {
    rows.push({ row, ...value });
  }
  return rows;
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
