import { promisify } from 'node:util';
import { gunzip, gunzipSync, gzip, gzipSync } from 'node:zlib';
import type { CubeStructure } from '../cube/structure';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Binary cube snapshot (tech spec §15.2).
 *
 *   8 bytes   magic "DPSNAP01"
 *   4 bytes   header length N (uint32, little endian)
 *   N bytes   header, JSON (UTF-8)
 *   per measure, in header order:
 *     4 bytes   compressed length M (uint32, little endian)
 *     M bytes   gzip (level 1) of the measure's Float64Array, little endian, NaN = null
 *
 * The header carries the versions, the intersection order and the week index, so a reader can
 * check a snapshot against the database before it trusts the values.
 */
const MAGIC = Buffer.from('DPSNAP01', 'ascii');
const FORMAT = 1;
const GZIP_LEVEL = 1;

export class SnapshotFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'SnapshotFormatError';
  }
}

export interface SnapshotHeader {
  readonly format: number;
  readonly cubeId: string;
  readonly scenarioId: string;
  readonly modelVersion: number;
  readonly scenarioVersion: number;
  readonly rowCount: number;
  readonly weekCount: number;
  /** Database intersection ids in row order: the intersection order of the values. */
  readonly rowIds: readonly string[];
  /** Database ids of the weeks in week order: the week index of the values. */
  readonly weekIds: readonly string[];
  /** Measure ids, in the order their value blocks follow the header. */
  readonly measureIds: readonly string[];
  /** ISO timestamp the snapshot was written at. */
  readonly writtenAt: string;
}

export interface DecodedSnapshot {
  readonly header: SnapshotHeader;
  readonly values: ReadonlyMap<string, Float64Array>;
}

export interface SnapshotContent<S extends SnapshotLayout = CubeStructure> {
  readonly cubeId: string;
  readonly scenarioId: string;
  readonly modelVersion: number;
  readonly scenarioVersion: number;
  readonly structure: S;
  readonly values: ReadonlyMap<string, Float64Array>;
  readonly writtenAt?: Date;
}

/**
 * The layout a snapshot records: rows by intersection id and weeks by id. A tree cube derives
 * its week ids from the time hierarchy; an attribute cube lists them.
 */
export type SnapshotLayout = Pick<CubeStructure, 'rowCount' | 'weekCount' | 'rowIds'> &
  (
    | { readonly time: CubeStructure['time']; readonly weekIds?: undefined }
    | { readonly weekIds: readonly string[] }
  );

function weekIds(structure: SnapshotLayout): string[] {
  if (structure.weekIds !== undefined) {
    return [...structure.weekIds];
  }
  const { time } = structure;
  const ids = new Array<string>(structure.weekCount);
  for (const [member, id] of time.ids.entries()) {
    if (time.isLeaf[member] === 1) {
      ids[time.leafLo[member] as number] = id;
    }
  }
  return ids;
}

function snapshotHeader(content: SnapshotContent<SnapshotLayout>): {
  header: SnapshotHeader;
  expected: number;
} {
  const { structure, values } = content;
  const header: SnapshotHeader = {
    format: FORMAT,
    cubeId: content.cubeId,
    scenarioId: content.scenarioId,
    modelVersion: content.modelVersion,
    scenarioVersion: content.scenarioVersion,
    rowCount: structure.rowCount,
    weekCount: structure.weekCount,
    rowIds: structure.rowIds,
    weekIds: weekIds(structure),
    measureIds: [...values.keys()],
    writtenAt: (content.writtenAt ?? new Date()).toISOString(),
  };
  return { header, expected: structure.rowCount * structure.weekCount };
}

function checkColumn(id: string, column: Float64Array, expected: number): Buffer {
  if (column.length !== expected) {
    throw new SnapshotFormatError(
      `measure "${id}" has ${column.length} values, expected ${expected}`,
    );
  }
  return Buffer.from(column.buffer, column.byteOffset, column.byteLength);
}

function assembleSnapshot(header: SnapshotHeader, blocks: readonly Buffer[]): Buffer {
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(MAGIC.length + 4);
  MAGIC.copy(prefix);
  prefix.writeUInt32LE(headerBytes.length, MAGIC.length);
  const parts: Buffer[] = [prefix, headerBytes];
  for (const block of blocks) {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(block.length);
    parts.push(length, block);
  }
  return Buffer.concat(parts);
}

/** Serialises one cube × scenario. Value blocks are compressed on the thread pool, not inline. */
export async function encodeSnapshot(content: SnapshotContent<SnapshotLayout>): Promise<Buffer> {
  const { header, expected } = snapshotHeader(content);
  const blocks = await Promise.all(
    header.measureIds.map((id) =>
      gzipAsync(checkColumn(id, content.values.get(id) as Float64Array, expected), {
        level: GZIP_LEVEL,
      }),
    ),
  );
  return assembleSnapshot(header, blocks);
}

/**
 * The same bytes as `encodeSnapshot`, compressed on the calling thread. For callers that cannot
 * await, such as the state machine of a scenario replica (design §5.1).
 */
export function encodeSnapshotSync(content: SnapshotContent<SnapshotLayout>): Buffer {
  const { header, expected } = snapshotHeader(content);
  return assembleSnapshot(
    header,
    header.measureIds.map((id) =>
      gzipSync(checkColumn(id, content.values.get(id) as Float64Array, expected), {
        level: GZIP_LEVEL,
      }),
    ),
  );
}

function parseHeader(raw: unknown): SnapshotHeader {
  const header = raw as Partial<Record<keyof SnapshotHeader, unknown>> | null;
  const isStrings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');
  const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0;
  if (
    header === null ||
    typeof header !== 'object' ||
    header.format !== FORMAT ||
    typeof header.cubeId !== 'string' ||
    typeof header.scenarioId !== 'string' ||
    !isCount(header.modelVersion) ||
    !isCount(header.scenarioVersion) ||
    !isCount(header.rowCount) ||
    !isCount(header.weekCount) ||
    !isStrings(header.rowIds) ||
    !isStrings(header.weekIds) ||
    !isStrings(header.measureIds) ||
    typeof header.writtenAt !== 'string' ||
    header.rowIds.length !== header.rowCount ||
    header.weekIds.length !== header.weekCount
  ) {
    throw new SnapshotFormatError('the snapshot header is not valid');
  }
  return header as SnapshotHeader;
}

/** The header of a snapshot and its still compressed value blocks, in measure order. */
function splitSnapshot(buffer: Buffer): { header: SnapshotHeader; blocks: Buffer[] } {
  if (buffer.length < MAGIC.length + 4 || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new SnapshotFormatError('not a cube snapshot (bad magic)');
  }
  const headerLength = buffer.readUInt32LE(MAGIC.length);
  let offset = MAGIC.length + 4;
  if (offset + headerLength > buffer.length) {
    throw new SnapshotFormatError('the snapshot is truncated (header)');
  }
  let rawHeader: unknown;
  try {
    rawHeader = JSON.parse(buffer.subarray(offset, offset + headerLength).toString('utf8'));
  } catch {
    throw new SnapshotFormatError('the snapshot header is not valid JSON');
  }
  const header = parseHeader(rawHeader);
  offset += headerLength;
  const blocks: Buffer[] = [];
  for (const id of header.measureIds) {
    if (offset + 4 > buffer.length) {
      throw new SnapshotFormatError(`the snapshot is truncated (measure "${id}")`);
    }
    const length = buffer.readUInt32LE(offset);
    offset += 4;
    if (offset + length > buffer.length) {
      throw new SnapshotFormatError(`the snapshot is truncated (measure "${id}")`);
    }
    blocks.push(buffer.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== buffer.length) {
    throw new SnapshotFormatError('the snapshot has trailing bytes');
  }
  return { header, blocks };
}

function toColumn(header: SnapshotHeader, index: number, raw: Buffer): Float64Array {
  const expected = header.rowCount * header.weekCount;
  if (raw.length !== expected * Float64Array.BYTES_PER_ELEMENT) {
    throw new SnapshotFormatError(
      `measure "${header.measureIds[index]}" has ${raw.length} bytes, expected ${expected * Float64Array.BYTES_PER_ELEMENT}`,
    );
  }
  const column = new Float64Array(expected);
  // Copy: the decompressed buffer may not be aligned for a Float64Array view.
  Buffer.from(column.buffer).set(raw);
  return column;
}

function invalidGzip(header: SnapshotHeader, index: number): SnapshotFormatError {
  return new SnapshotFormatError(`measure "${header.measureIds[index]}" is not valid gzip data`);
}

/** Parses and checks a snapshot. Throws `SnapshotFormatError` for anything that is not one. */
export async function decodeSnapshot(buffer: Buffer): Promise<DecodedSnapshot> {
  const { header, blocks } = splitSnapshot(buffer);
  const columns = await Promise.all(
    blocks.map(async (block, index) => {
      let raw: Buffer;
      try {
        raw = await gunzipAsync(block);
      } catch {
        throw invalidGzip(header, index);
      }
      return toColumn(header, index, raw);
    }),
  );
  return {
    header,
    values: new Map(header.measureIds.map((id, i) => [id, columns[i] as Float64Array])),
  };
}

/** `decodeSnapshot` on the calling thread, for callers that cannot await. */
export function decodeSnapshotSync(buffer: Buffer): DecodedSnapshot {
  const { header, blocks } = splitSnapshot(buffer);
  const columns = blocks.map((block, index) => {
    let raw: Buffer;
    try {
      raw = gunzipSync(block);
    } catch {
      throw invalidGzip(header, index);
    }
    return toColumn(header, index, raw);
  });
  return {
    header,
    values: new Map(header.measureIds.map((id, i) => [id, columns[i] as Float64Array])),
  };
}

const ID = /^[0-9]+$/;

function requireId(label: string, value: string | number): string {
  const text = String(value);
  if (!ID.test(text)) {
    throw new RangeError(`${label} must be a whole number, got "${text}"`);
  }
  return text;
}

export interface SnapshotTarget {
  readonly cubeId: string | number;
  readonly scenarioId: string | number;
}

/** `snapshots/<cube>/<scenario>/` */
export function snapshotPrefix(target: SnapshotTarget): string {
  return `snapshots/${requireId('cubeId', target.cubeId)}/${requireId('scenarioId', target.scenarioId)}/`;
}

/** `snapshots/<cube>/<scenario>/<modelVersion>-<scenarioVersion>.bin` */
export function snapshotKey(
  target: SnapshotTarget,
  modelVersion: number,
  scenarioVersion: number,
): string {
  return `${snapshotPrefix(target)}${requireId('modelVersion', modelVersion)}-${requireId('scenarioVersion', scenarioVersion)}.bin`;
}

/** `snapshots/<cube>/<scenario>/latest.json` */
export function latestPointerKey(target: SnapshotTarget): string {
  return `${snapshotPrefix(target)}latest.json`;
}

export const SNAPSHOT_REQUEST_PREFIX = 'snapshot-requests/';

/** `snapshot-requests/<cube>/<scenario>/<id>.json`: a marker asking for a fresh snapshot. */
export function snapshotRequestKey(target: SnapshotTarget, requestId: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(requestId)) {
    throw new RangeError('a snapshot request id may only hold letters, digits and hyphens');
  }
  return `${SNAPSHOT_REQUEST_PREFIX}${requireId('cubeId', target.cubeId)}/${requireId('scenarioId', target.scenarioId)}/${requestId}.json`;
}

/** The cube and scenario a marker key asks for, or undefined for any other key. */
export function parseSnapshotRequestKey(key: string): SnapshotTarget | undefined {
  const match = /^snapshot-requests\/([0-9]+)\/([0-9]+)\/[A-Za-z0-9-]{1,64}\.json$/.exec(key);
  return match === null
    ? undefined
    : { cubeId: match[1] as string, scenarioId: match[2] as string };
}

/** What `latest.json` holds. */
export interface LatestPointer {
  readonly key: string;
  readonly modelVersion: number;
  readonly scenarioVersion: number;
  readonly writtenAt: string;
}

export function parseLatestPointer(text: string): LatestPointer | undefined {
  try {
    const value = JSON.parse(text) as Partial<LatestPointer> | null;
    if (
      value !== null &&
      typeof value.key === 'string' &&
      typeof value.writtenAt === 'string' &&
      Number.isInteger(value.modelVersion) &&
      Number.isInteger(value.scenarioVersion)
    ) {
      return value as LatestPointer;
    }
  } catch {
    // A pointer that cannot be read is treated as absent and overwritten by the next writer.
  }
  return undefined;
}

/** Orders snapshots: a newer model version wins, then a newer scenario version. */
export function isNewer(
  candidate: { modelVersion: number; scenarioVersion: number },
  current: { modelVersion: number; scenarioVersion: number },
): boolean {
  return (
    candidate.modelVersion > current.modelVersion ||
    (candidate.modelVersion === current.modelVersion &&
      candidate.scenarioVersion > current.scenarioVersion)
  );
}
