import { gunzipSync, gzipSync } from 'node:zlib';
import type { AttributeCubeStructure } from '../attribute_cube/structure';

/**
 * The **change summary** of one audit row (tech spec D30, §4.3): every cell the edit changed, as
 * the main items of its intersection and its week, with the value before and after. Ids rather
 * than positions, so a summary still resolves after a model change moves rows or weeks, and a
 * history read uses **today's** attribute values of those main items (D29).
 *
 * The delta of an edit carries one summary per audit row; the projection consumer copies it into
 * the `AUDIT#` item, inline up to `INLINE_SUMMARY_BYTES` and otherwise under `audit-changes/`.
 */

/** Summaries up to this size stay inside the `AUDIT#` item (DynamoDB items hold 400 KB). */
export const INLINE_SUMMARY_BYTES = 64 * 1024;

/** The S3 prefix of summaries too large to inline. Kept as long as the audit trail. */
export const AUDIT_CHANGES_PREFIX = 'audit-changes/';

function padded(value: number, width: number): string {
  return String(value).padStart(width, '0');
}

/**
 * Key of a summary blob. One audit row has one key, so a replayed projection writes the same
 * object again rather than a second one.
 */
export function auditChangesKey(scenarioId: string, version: number, index: number): string {
  return `${AUDIT_CHANGES_PREFIX}${scenarioId}/${padded(version, 12)}-${padded(index, 5)}.bin`;
}

/** One changed cell of a cube, in the replica's positions. */
export interface ChangedCell {
  readonly row: number;
  readonly week: number;
  readonly previous: number | null;
  readonly value: number | null;
}

export interface ChangeSummary {
  readonly cubeId: string;
  /** The cube's dimensions, in the order of each tuple. */
  readonly dimensionIds: readonly string[];
  /** Distinct main-item tuples of the changed cells (one main item id per dimension). */
  readonly tuples: readonly (readonly string[])[];
  /** Distinct week ids of the changed cells. */
  readonly weekIds: readonly string[];
  /** Per changed cell: its tuple and week, by index into the lists above. */
  readonly tupleIndex: Int32Array;
  readonly weekIndex: Int32Array;
  /** Values before and after; `NaN` is null. */
  readonly previous: Float64Array;
  readonly value: Float64Array;
}

/** The payload is not a change summary this release can read. */
export class ChangeSummaryFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ChangeSummaryFormatError';
  }
}

/** The summary of the cells one edit changed in one cube. */
export function buildChangeSummary(
  structure: AttributeCubeStructure,
  cells: readonly ChangedCell[],
): ChangeSummary {
  const tupleOfRow = new Map<number, number>();
  const tuples: string[][] = [];
  const weekOf = new Map<number, number>();
  const weekIds: string[] = [];
  const tupleIndex = new Int32Array(cells.length);
  const weekIndex = new Int32Array(cells.length);
  const previous = new Float64Array(cells.length);
  const value = new Float64Array(cells.length);
  cells.forEach((cell, at) => {
    let tuple = tupleOfRow.get(cell.row);
    if (tuple === undefined) {
      if (cell.row < 0 || cell.row >= structure.rowCount) {
        throw new RangeError(`row ${String(cell.row)} is not an intersection of the cube`);
      }
      tuple = tuples.length;
      tupleOfRow.set(cell.row, tuple);
      tuples.push(
        structure.dimensionIds.map(
          (_, d) =>
            structure.mainItemIds[d]?.[
              structure.positions[cell.row * structure.stride + d] as number
            ] as string,
        ),
      );
    }
    let week = weekOf.get(cell.week);
    if (week === undefined) {
      const id = structure.weekIds[cell.week];
      if (id === undefined) {
        throw new RangeError(`week ${String(cell.week)} is not in the horizon`);
      }
      week = weekIds.length;
      weekOf.set(cell.week, week);
      weekIds.push(id);
    }
    tupleIndex[at] = tuple;
    weekIndex[at] = week;
    previous[at] = cell.previous ?? Number.NaN;
    value[at] = cell.value ?? Number.NaN;
  });
  return {
    cubeId: structure.cubeId,
    dimensionIds: structure.dimensionIds,
    tuples,
    weekIds,
    tupleIndex,
    weekIndex,
    previous,
    value,
  };
}

interface Header {
  readonly cubeId: string;
  readonly dimensionIds: readonly string[];
  readonly tuples: readonly (readonly string[])[];
  readonly weekIds: readonly string[];
  readonly cells: number;
}

function align8(length: number): number {
  return Math.ceil(length / 8) * 8;
}

/** Serialises a summary: gzip of a JSON header followed by the four packed arrays. */
export function encodeChangeSummary(summary: ChangeSummary): Uint8Array {
  const header: Header = {
    cubeId: summary.cubeId,
    dimensionIds: summary.dimensionIds,
    tuples: summary.tuples,
    weekIds: summary.weekIds,
    cells: summary.tupleIndex.length,
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(headerBytes.length);
  const chunks = [summary.tupleIndex, summary.weekIndex, summary.previous, summary.value].map(
    (array) => {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      const padded = new Uint8Array(align8(bytes.length));
      padded.set(bytes);
      return padded;
    },
  );
  return gzipSync(Buffer.concat([prefix, headerBytes, ...chunks]), { level: 1 });
}

function isHeader(value: unknown): value is Header {
  const header = value as Partial<Header> | null;
  const strings = (list: unknown): boolean =>
    Array.isArray(list) && list.every((item) => typeof item === 'string');
  return (
    header !== null &&
    typeof header === 'object' &&
    typeof header.cubeId === 'string' &&
    strings(header.dimensionIds) &&
    Array.isArray(header.tuples) &&
    header.tuples.every(
      (tuple) => strings(tuple) && tuple.length === (header.dimensionIds as string[]).length,
    ) &&
    strings(header.weekIds) &&
    Number.isInteger(header.cells) &&
    (header.cells as number) >= 0
  );
}

/** Parses a summary. Throws `ChangeSummaryFormatError` for anything that is not one. */
export function decodeChangeSummary(payload: Uint8Array): ChangeSummary {
  let raw: Buffer;
  try {
    raw = gunzipSync(payload);
  } catch {
    throw new ChangeSummaryFormatError('the change summary is not valid gzip data');
  }
  if (raw.length < 4) {
    throw new ChangeSummaryFormatError('the change summary is truncated (header)');
  }
  const headerLength = raw.readUInt32LE(0);
  if (4 + headerLength > raw.length) {
    throw new ChangeSummaryFormatError('the change summary is truncated (header)');
  }
  let header: unknown;
  try {
    header = JSON.parse(raw.subarray(4, 4 + headerLength).toString('utf8'));
  } catch {
    throw new ChangeSummaryFormatError('the change summary header is not valid JSON');
  }
  if (!isHeader(header)) {
    throw new ChangeSummaryFormatError('the change summary header is not valid');
  }
  let offset = 4 + headerLength;
  const take = <T extends Int32Array | Float64Array>(
    make: (buffer: ArrayBuffer) => T,
    bytesPer: number,
  ): T => {
    const bytes = header.cells * bytesPer;
    if (offset + align8(bytes) > raw.length) {
      throw new ChangeSummaryFormatError('the change summary is truncated (arrays)');
    }
    const copy = new Uint8Array(raw.subarray(offset, offset + bytes)).buffer;
    offset += align8(bytes);
    return make(copy);
  };
  const tupleIndex = take((b) => new Int32Array(b), 4);
  const weekIndex = take((b) => new Int32Array(b), 4);
  const previous = take((b) => new Float64Array(b), 8);
  const value = take((b) => new Float64Array(b), 8);
  if (offset !== raw.length) {
    throw new ChangeSummaryFormatError('the change summary has trailing bytes');
  }
  for (let at = 0; at < header.cells; at += 1) {
    if (
      (tupleIndex[at] as number) < 0 ||
      (tupleIndex[at] as number) >= header.tuples.length ||
      (weekIndex[at] as number) < 0 ||
      (weekIndex[at] as number) >= header.weekIds.length
    ) {
      throw new ChangeSummaryFormatError(
        `cell ${String(at)} names a tuple or week it does not list`,
      );
    }
  }
  return {
    cubeId: header.cubeId,
    dimensionIds: header.dimensionIds,
    tuples: header.tuples,
    weekIds: header.weekIds,
    tupleIndex,
    weekIndex,
    previous,
    value,
  };
}
