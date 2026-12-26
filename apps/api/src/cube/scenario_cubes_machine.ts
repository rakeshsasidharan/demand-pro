import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { StateMachine } from '../event_log/scenario_replica';
import {
  assertSupportedFormat,
  DEFAULT_FORMAT_POLICY,
  type FormatPolicy,
} from '../event_log/stored_format';
import type { ModelDocument } from '../model_document/document';
import { indexModel, type LoadedModel } from '../model_document/loaded_model';
import { decodeSnapshotSync, encodeSnapshotSync } from '../snapshot/snapshot_format';
import { ValueCounts } from '../event_log/value_counts';
import { decodeDelta, type CellDelta } from './cell_delta';
import { decodeCountSection, encodeCountSection } from './value_counts_section';
import type { LoadedCube } from './loaded_cube';
import type { ScenarioCubeOptions } from './scenario_cube';
import {
  buildLoadedCube,
  emptyScenarioCubes,
  rebaseScenarioCubes,
  type CubeHolds,
  type ScenarioCubes,
} from './scenario_cubes';

/**
 * A scenario's state as the replica of design §5.1 sees it: the model document it is laid out
 * on, kept with the state so a base can embed it, and the cubes.
 */
export interface ScenarioCubesState extends ScenarioCubes {
  /** The stored bytes of `model`, as `models/<writeId>.json.gz` holds them. */
  readonly modelBytes: Uint8Array;
  /**
   * Cells of deltas applied since this state was loaded, which is how far it has run past its
   * base. The registry asks for a compaction when it grows large (design §5.4).
   */
  catchUpCells: number;
}

/** The base blob is not one this release can read. */
export class BaseFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'BaseFormatError';
  }
}

/**
 * Whole scenario state at a version (design §2, `bases/`):
 *
 *   8 bytes   magic "DPBASE02"
 *   4 bytes   manifest length N (uint32, little endian), then N bytes of JSON:
 *             `{ cubes: [{ cubeId, holds: { <measureId>: [row, week, row, week, ...] } }] }`
 *   4 bytes   model document length M (uint32), then the M stored bytes of the document the
 *             state is laid out on, so a base needs nothing else to be read (§5.1)
 *   per cube, in manifest order:
 *     4 bytes   snapshot length (uint32), then one snapshot of `snapshot_format.ts`
 *   4 bytes   count section length (uint32), then the section of `value_counts_section.ts`:
 *             how many non-null cells each measure holds on each intersection, counted from the
 *             values when the base is written, never summed (design §14.3)
 */
const MAGIC = Buffer.from('DPBASE02', 'ascii');

interface Manifest {
  readonly cubes: ReadonlyArray<{
    readonly cubeId: string;
    readonly holds: Readonly<Record<string, readonly number[]>>;
  }>;
}

export interface ScenarioCubesMachineOptions {
  readonly cube?: ScenarioCubeOptions;
  readonly formats?: FormatPolicy;
  /** Loaded models kept by content, so a base and its thaw share one load. Default 4. */
  readonly modelCacheSize?: number;
}

/**
 * The state machine of a scenario of cubes: it builds, extends, rebases and serialises
 * `ScenarioCubesState`, and applies delta payloads (`cell_delta.ts`).
 */
export class ScenarioCubesMachine implements StateMachine<ScenarioCubesState> {
  private readonly models = new Map<string, LoadedModel>();

  public constructor(private readonly options: ScenarioCubesMachineOptions = {}) {}

  public empty(model: Uint8Array | undefined): ScenarioCubesState {
    if (model === undefined) {
      throw new BaseFormatError('a scenario cannot start without a model document');
    }
    return {
      ...emptyScenarioCubes(this.loadModel(model), this.options.cube),
      modelBytes: model,
      catchUpCells: 0,
    };
  }

  public decode(body: Uint8Array, model?: Uint8Array): ScenarioCubesState {
    const parts = splitBase(body);
    const { manifest } = parts;
    const embedded = new Uint8Array(parts.model);
    const stored = this.loadModel(embedded);
    const decoded = new Map<string, LoadedCube>();
    for (const section of manifest.cubes) {
      const snapshot = decodeSnapshotSync(parts.cubes.get(section.cubeId) as Buffer);
      const cubeIndex = stored.cubeById.get(section.cubeId);
      if (cubeIndex === undefined || snapshot.header.cubeId !== section.cubeId) {
        throw new BaseFormatError(`the base holds cube ${section.cubeId}, which its model lacks`);
      }
      const loaded = buildLoadedCube(
        stored,
        cubeIndex,
        snapshot.values,
        holdsOf(section.holds),
        this.options.cube,
      );
      const { structure } = loaded;
      if (
        snapshot.header.rowIds.length !== structure.rowCount ||
        snapshot.header.weekCount !== structure.weekCount ||
        snapshot.header.rowIds.some((id, row) => id !== structure.rowIds[row])
      ) {
        throw new BaseFormatError(
          `the values of cube ${section.cubeId} do not match its layout in the embedded model`,
        );
      }
      decoded.set(section.cubeId, loaded);
    }
    const state: ScenarioCubesState = {
      model: stored,
      cubes: decoded,
      modelBytes: embedded,
      catchUpCells: 0,
    };
    return model === undefined ? state : this.rebase(state, model);
  }

  public encode(state: ScenarioCubesState): Uint8Array {
    const sections = [...state.cubes.entries()];
    const manifest: Manifest = {
      cubes: sections.map(([cubeId, loaded]) => ({
        cubeId,
        holds: Object.fromEntries(
          [...loaded.cube.heldCells()].map(([measureId, cells]) => [
            measureId,
            cells.flatMap((cell) => [cell.row, cell.week]),
          ]),
        ),
      })),
    };
    const parts: Buffer[] = [MAGIC];
    const part = (bytes: Uint8Array): void => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(bytes.length);
      parts.push(length, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    };
    part(Buffer.from(JSON.stringify(manifest), 'utf8'));
    part(state.modelBytes);
    for (const [cubeId, loaded] of sections) {
      part(
        encodeSnapshotSync({
          cubeId,
          scenarioId: '0',
          modelVersion: state.model.document.modelVersion,
          scenarioVersion: 0,
          structure: loaded.structure,
          values: loaded.values,
        }),
      );
    }
    part(encodeCountSection(sections.map(([, loaded]) => loaded)));
    return Buffer.concat(parts);
  }

  public apply(state: ScenarioCubesState, payload: Uint8Array): void {
    const delta = decodeDelta(payload);
    this.applyDelta(state, delta);
    state.catchUpCells += delta.cubes.reduce((sum, cube) => sum + cube.cells.length, 0);
  }

  /** Applies an already decoded delta, as the replica of the request that wrote it does. */
  public applyDelta(state: ScenarioCubes, delta: CellDelta): void {
    for (const section of delta.cubes) {
      const loaded = state.cubes.get(section.cubeId);
      if (loaded === undefined) {
        throw new BaseFormatError(`a delta names cube ${section.cubeId}, which the model lacks`);
      }
      loaded.cube.applyEdits(section.cells);
      loaded.cube.applyHoldChanges(section.holds);
    }
  }

  public rebase(state: ScenarioCubesState, model: Uint8Array | undefined): ScenarioCubesState {
    if (model === undefined) {
      return state;
    }
    const next = this.loadModel(model);
    return {
      ...rebaseScenarioCubes(state, next, this.options.cube),
      modelBytes: model,
      catchUpCells: state.catchUpCells,
    };
  }

  /** The loaded model of stored document bytes, shared between states of the same content. */
  public loadModel(stored: Uint8Array): LoadedModel {
    const key = createHash('sha1').update(stored).digest('hex');
    const cached = this.models.get(key);
    if (cached !== undefined) {
      this.models.delete(key);
      this.models.set(key, cached);
      return cached;
    }
    const model = indexModel(readDocument(stored, this.options.formats));
    this.models.set(key, model);
    while (this.models.size > (this.options.modelCacheSize ?? 4)) {
      const oldest = this.models.keys().next();
      if (oldest.done) {
        break;
      }
      this.models.delete(oldest.value);
    }
    return model;
  }
}

/** The parts of a base, found without decoding any cube. */
interface BaseParts {
  readonly manifest: Manifest;
  readonly model: Buffer;
  /** The snapshot of each cube, by cube id. */
  readonly cubes: ReadonlyMap<string, Buffer>;
  readonly counts: Buffer;
}

function splitBase(body: Uint8Array): BaseParts {
  const buffer = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (buffer.length < MAGIC.length + 8 || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BaseFormatError('not a scenario base (bad magic)');
  }
  let offset = MAGIC.length;
  const take = (what: string): Buffer => {
    if (offset + 4 > buffer.length) {
      throw new BaseFormatError(`the base is truncated (${what})`);
    }
    const length = buffer.readUInt32LE(offset);
    offset += 4;
    if (offset + length > buffer.length) {
      throw new BaseFormatError(`the base is truncated (${what})`);
    }
    const part = buffer.subarray(offset, offset + length);
    offset += length;
    return part;
  };
  let manifest: Manifest;
  try {
    manifest = JSON.parse(take('manifest').toString('utf8')) as Manifest;
  } catch (error) {
    if (error instanceof BaseFormatError) {
      throw error;
    }
    throw new BaseFormatError('the base manifest is not valid JSON');
  }
  if (!Array.isArray(manifest.cubes)) {
    throw new BaseFormatError('the base manifest is not valid');
  }
  const model = take('model document');
  const cubes = new Map<string, Buffer>();
  for (const section of manifest.cubes) {
    cubes.set(section.cubeId, take(`cube ${section.cubeId}`));
  }
  const counts = take('counts');
  if (offset !== buffer.length) {
    throw new BaseFormatError('the base has trailing bytes');
  }
  return { manifest, model, cubes, counts };
}

/**
 * The value counts a base carries (design §14.3), read without decoding its cubes: the guards of
 * a model change sum these over the scenarios frozen by the change.
 */
export function baseValueCounts(body: Uint8Array): ValueCounts {
  return decodeCountSection(splitBase(body).counts);
}

/**
 * What a base carries, for a scenario copy that reuses it (design §15.4): the non-null values
 * from its count section and the held cells from its manifest, without decoding any cube.
 */
export function baseCopyCounts(body: Uint8Array): { copiedValues: number; copiedHolds: number } {
  const parts = splitBase(body);
  let copiedValues = 0;
  for (const total of decodeCountSection(parts.counts).totals().values()) {
    copiedValues += total;
  }
  let copiedHolds = 0;
  for (const section of parts.manifest.cubes) {
    for (const pairs of Object.values(section.holds)) {
      copiedHolds += pairs.length / 2;
    }
  }
  return { copiedValues, copiedHolds };
}

function holdsOf(raw: Readonly<Record<string, readonly number[]>>): CubeHolds {
  const holds = new Map<string, Array<{ row: number; week: number }>>();
  for (const [measureId, pairs] of Object.entries(raw)) {
    const cells: Array<{ row: number; week: number }> = [];
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      cells.push({ row: pairs[i] as number, week: pairs[i + 1] as number });
    }
    holds.set(measureId, cells);
  }
  return holds;
}

/** Reads stored model document bytes on the calling thread, as the state machine must. */
function readDocument(
  stored: Uint8Array,
  policy: FormatPolicy = DEFAULT_FORMAT_POLICY,
): ModelDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gunzipSync(stored).toString('utf8'));
  } catch {
    assertSupportedFormat('model document', undefined, policy);
    throw new BaseFormatError('the model document is not readable');
  }
  const document = parsed as Record<string, unknown> | null;
  assertSupportedFormat('model document', document?.['format'], policy);
  return document as unknown as ModelDocument;
}
