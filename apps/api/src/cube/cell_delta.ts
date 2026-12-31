import { gunzipSync, gzipSync } from 'node:zlib';
import { DELTA_SUMMARY_FORMAT } from '../event_log/stored_format';
import type { CountEffect } from '../event_log/value_counts';
import type { CellEdit, HoldChange } from './scenario_cube';

/**
 * The payload of one `delta` log entry (design §3, §10): the changed base cells and holds of
 * every cube a request touched, as packed arrays, plus the audit rows of the request, which
 * travel inside the entry so the audit trail commits with the values (§5.6).
 */

/** One audit row: a user edit or a hold, however many leaves it touched. */
export interface DeltaAuditRow {
  readonly measureId: string;
  readonly scope: Readonly<Record<string, unknown>>;
  readonly oldAggregate: number | null;
  readonly newAggregate: number | null;
  readonly method: string;
  readonly factor: number | null;
  readonly leafCount: number;
  /** Held leaves in scope that were left alone (D23). */
  readonly heldCount: number;
  readonly reasonCode: string | null;
  readonly note: string | null;
}

export interface CubeDelta {
  readonly cubeId: string;
  readonly cells: readonly CellEdit[];
  readonly holds: readonly HoldChange[];
}

export type DeltaSource = 'ui' | 'paste' | 'import';

export interface CellDelta {
  readonly source: DeltaSource;
  readonly cubes: readonly CubeDelta[];
  readonly audit: readonly DeltaAuditRow[];
  /**
   * What the delta does to the value counts (design §14.3): +1 for a cell that gains a value, -1
   * for one that loses it, per measure and intersection. The writer records them because only it
   * knows each cell's old value; the guards of a model change add them to the base's counts.
   */
  readonly effects: readonly CountEffect[];
  /**
   * One encoded change summary per audit row (tech spec D30, `attribute_history/change_summary`),
   * or null for a row without one (a hold, or a tree-model edit). Absent on deltas that carry
   * none. A delta with summaries is sealed in `deltaWriteFormat`.
   */
  readonly summaries?: readonly (Uint8Array | null)[];
}

/** The format to seal a delta with: 2 when it carries a change summary, else 1. */
export function deltaWriteFormat(delta: CellDelta): number {
  return delta.summaries?.some((summary) => summary !== null) === true ? DELTA_SUMMARY_FORMAT : 1;
}

/** The payload is not a delta this release can read. */
export class DeltaFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'DeltaFormatError';
  }
}

interface CubeSection {
  readonly cubeId: string;
  readonly measureIds: readonly string[];
  readonly cells: number;
  readonly holds: number;
}

interface Header {
  readonly source: DeltaSource;
  readonly audit: readonly DeltaAuditRow[];
  readonly effects: readonly CountEffect[];
  readonly cubes: readonly CubeSection[];
  /** Byte length of each audit row's summary, 0 for none; the bytes follow the cube arrays. */
  readonly summaries?: readonly number[];
}

const GZIP_LEVEL = 1;

function align8(length: number): number {
  return Math.ceil(length / 8) * 8;
}

/** Serialises a delta: gzip of a JSON header followed by the packed arrays of each cube. */
export function encodeDelta(delta: CellDelta): Uint8Array {
  const sections: CubeSection[] = [];
  const chunks: Uint8Array[] = [];
  for (const cube of delta.cubes) {
    const measureIds = [
      ...new Set([...cube.cells.map((c) => c.measureId), ...cube.holds.map((h) => h.measureId)]),
    ];
    const measureIndex = new Map(measureIds.map((id, index) => [id, index]));
    const cellCount = cube.cells.length;
    const holdCount = cube.holds.length;
    const cellMeasure = new Int32Array(cellCount);
    const cellRow = new Int32Array(cellCount);
    const cellWeek = new Int32Array(cellCount);
    const cellValue = new Float64Array(cellCount);
    cube.cells.forEach((cell, i) => {
      cellMeasure[i] = measureIndex.get(cell.measureId) as number;
      cellRow[i] = cell.row;
      cellWeek[i] = cell.week;
      cellValue[i] = cell.value ?? Number.NaN;
    });
    const holdMeasure = new Int32Array(holdCount);
    const holdRow = new Int32Array(holdCount);
    const holdWeek = new Int32Array(holdCount);
    const holdFlag = new Uint8Array(holdCount);
    cube.holds.forEach((hold, i) => {
      holdMeasure[i] = measureIndex.get(hold.measureId) as number;
      holdRow[i] = hold.row;
      holdWeek[i] = hold.week;
      holdFlag[i] = hold.held ? 1 : 0;
    });
    sections.push({ cubeId: cube.cubeId, measureIds, cells: cellCount, holds: holdCount });
    for (const array of [
      cellMeasure,
      cellRow,
      cellWeek,
      cellValue,
      holdMeasure,
      holdRow,
      holdWeek,
      holdFlag,
    ]) {
      const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      const padded = new Uint8Array(align8(bytes.length));
      padded.set(bytes);
      chunks.push(padded);
    }
  }
  let summaryLengths: number[] | undefined;
  if (delta.summaries !== undefined) {
    if (delta.summaries.length !== delta.audit.length) {
      throw new RangeError('a delta needs one summary entry per audit row');
    }
    summaryLengths = delta.summaries.map((summary) => summary?.byteLength ?? 0);
    for (const summary of delta.summaries) {
      if (summary !== null && summary.byteLength > 0) {
        const padded = new Uint8Array(align8(summary.byteLength));
        padded.set(summary);
        chunks.push(padded);
      }
    }
  }
  const header: Header = {
    source: delta.source,
    audit: delta.audit,
    effects: delta.effects,
    cubes: sections,
    ...(summaryLengths === undefined ? {} : { summaries: summaryLengths }),
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const lengthPrefix = Buffer.alloc(4);
  lengthPrefix.writeUInt32LE(headerBytes.length);
  return gzipSync(Buffer.concat([lengthPrefix, headerBytes, ...chunks]), { level: GZIP_LEVEL });
}

function isHeader(value: unknown): value is Header {
  const header = value as Partial<Header> | null;
  return (
    header !== null &&
    typeof header === 'object' &&
    (header.source === 'ui' || header.source === 'paste' || header.source === 'import') &&
    Array.isArray(header.audit) &&
    Array.isArray(header.effects) &&
    header.effects.every(
      (effect) =>
        typeof effect.measureId === 'string' &&
        typeof effect.intersectionId === 'string' &&
        Number.isInteger(effect.delta),
    ) &&
    Array.isArray(header.cubes) &&
    header.cubes.every(
      (cube) =>
        typeof cube.cubeId === 'string' &&
        Array.isArray(cube.measureIds) &&
        Number.isInteger(cube.cells) &&
        cube.cells >= 0 &&
        Number.isInteger(cube.holds) &&
        cube.holds >= 0,
    ) &&
    (header.summaries === undefined ||
      (Array.isArray(header.summaries) &&
        header.summaries.length === header.audit.length &&
        header.summaries.every((length) => Number.isInteger(length) && length >= 0)))
  );
}

/** Parses a delta. Throws `DeltaFormatError` for anything that is not one. */
export function decodeDelta(payload: Uint8Array): CellDelta {
  let raw: Buffer;
  try {
    raw = gunzipSync(payload);
  } catch {
    throw new DeltaFormatError('the delta is not valid gzip data');
  }
  if (raw.length < 4) {
    throw new DeltaFormatError('the delta is truncated (header)');
  }
  const headerLength = raw.readUInt32LE(0);
  if (4 + headerLength > raw.length) {
    throw new DeltaFormatError('the delta is truncated (header)');
  }
  let header: unknown;
  try {
    header = JSON.parse(raw.subarray(4, 4 + headerLength).toString('utf8'));
  } catch {
    throw new DeltaFormatError('the delta header is not valid JSON');
  }
  if (!isHeader(header)) {
    throw new DeltaFormatError('the delta header is not valid');
  }
  let offset = 4 + headerLength;
  const take = <T extends Int32Array | Float64Array | Uint8Array>(
    make: (buffer: ArrayBuffer) => T,
    count: number,
    bytesPer: number,
  ): T => {
    const bytes = count * bytesPer;
    if (offset + align8(bytes) > raw.length) {
      throw new DeltaFormatError('the delta is truncated (arrays)');
    }
    // A copy: the decompressed buffer is not aligned for typed array views.
    const copy = new Uint8Array(raw.subarray(offset, offset + bytes)).buffer;
    offset += align8(bytes);
    return make(copy);
  };
  const cubes: CubeDelta[] = header.cubes.map((section) => {
    const cellMeasure = take((b) => new Int32Array(b), section.cells, 4);
    const cellRow = take((b) => new Int32Array(b), section.cells, 4);
    const cellWeek = take((b) => new Int32Array(b), section.cells, 4);
    const cellValue = take((b) => new Float64Array(b), section.cells, 8);
    const holdMeasure = take((b) => new Int32Array(b), section.holds, 4);
    const holdRow = take((b) => new Int32Array(b), section.holds, 4);
    const holdWeek = take((b) => new Int32Array(b), section.holds, 4);
    const holdFlag = take((b) => new Uint8Array(b), section.holds, 1);
    const measureAt = (index: number): string => {
      const id = section.measureIds[index];
      if (id === undefined) {
        throw new DeltaFormatError(`the delta names measure #${index} which it does not list`);
      }
      return id;
    };
    const cells: CellEdit[] = [];
    for (let i = 0; i < section.cells; i += 1) {
      const value = cellValue[i] as number;
      cells.push({
        measureId: measureAt(cellMeasure[i] as number),
        row: cellRow[i] as number,
        week: cellWeek[i] as number,
        value: Number.isNaN(value) ? null : value,
      });
    }
    const holds: HoldChange[] = [];
    for (let i = 0; i < section.holds; i += 1) {
      holds.push({
        measureId: measureAt(holdMeasure[i] as number),
        row: holdRow[i] as number,
        week: holdWeek[i] as number,
        held: holdFlag[i] === 1,
      });
    }
    return { cubeId: section.cubeId, cells, holds };
  });
  let summaries: (Uint8Array | null)[] | undefined;
  if (header.summaries !== undefined) {
    summaries = header.summaries.map((length) => {
      if (length === 0) {
        return null;
      }
      if (offset + align8(length) > raw.length) {
        throw new DeltaFormatError('the delta is truncated (summaries)');
      }
      const bytes = new Uint8Array(raw.subarray(offset, offset + length));
      offset += align8(length);
      return bytes;
    });
  }
  if (offset !== raw.length) {
    throw new DeltaFormatError('the delta has trailing bytes');
  }
  return {
    source: header.source,
    cubes,
    audit: header.audit,
    effects: header.effects,
    ...(summaries === undefined ? {} : { summaries }),
  };
}
