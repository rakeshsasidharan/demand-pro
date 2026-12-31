import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { StateMachine } from '../event_log/scenario_replica';
import { assertSupportedFormat, type FormatPolicy } from '../event_log/stored_format';
import {
  attributeCopySource,
  emptyAttributeCubes,
  rebaseAttributeCubes,
  type AttributeLoadedCube,
  type AttributeScenarioCubes,
  type CopySource,
} from '../attribute_cube/attribute_state';
import type { AttributeCubeOptions } from '../attribute_cube/attribute_cube';
import { buildAttributeLoadedCube } from '../attribute_cube/attribute_state';
import {
  ATTRIBUTE_MODEL_FORMAT,
  ATTRIBUTE_MODEL_POLICY,
  attributeDocumentFromStored,
  type AttributeModelDocument,
} from '../model_document/attribute_document';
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
  weekIdsOf,
  type CubeHolds,
  type ScenarioCubes,
} from './scenario_cubes';

interface StateCommon {
  /** The stored bytes of the model document, as `models/<writeId>.json.gz` holds them. */
  readonly modelBytes: Uint8Array;
  /**
   * Cells of deltas applied since this state was loaded, which is how far it has run past its
   * base. The registry asks for a compaction when it grows large (design §5.4).
   */
  catchUpCells: number;
}

/** A scenario on the tree model: member hierarchies and level-based cubes. */
export interface TreeScenarioState extends ScenarioCubes, StateCommon {
  readonly kind: 'tree';
}

/** A scenario on the attribute model (tech spec D27): main items, attributes and postings. */
export interface AttributeScenarioState extends AttributeScenarioCubes, StateCommon {
  readonly kind: 'attribute';
}

/**
 * A scenario's state as the replica of design §5.1 sees it: the model document it is laid out
 * on, kept with the state so a base can embed it, and the cubes. Its kind follows the format of
 * that document: the conversion (tech spec §4.6) moves every scenario from `tree` to `attribute`.
 */
export type ScenarioCubesState = TreeScenarioState | AttributeScenarioState;

/** A loaded model document of either format. */
export type LoadedDocument =
  | { readonly kind: 'tree'; readonly model: LoadedModel }
  | { readonly kind: 'attribute'; readonly document: AttributeModelDocument };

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
  readonly attributeCube?: AttributeCubeOptions;
  readonly formats?: FormatPolicy;
  /** Loaded models kept by content, so a base and its thaw share one load. Default 4. */
  readonly modelCacheSize?: number;
}

/**
 * The state machine of a scenario of cubes: it builds, extends, rebases and serialises
 * `ScenarioCubesState`, and applies delta payloads (`cell_delta.ts`).
 */
export class ScenarioCubesMachine implements StateMachine<ScenarioCubesState> {
  private readonly models = new Map<string, LoadedDocument>();

  public constructor(private readonly options: ScenarioCubesMachineOptions = {}) {}

  public empty(model: Uint8Array | undefined): ScenarioCubesState {
    if (model === undefined) {
      throw new BaseFormatError('a scenario cannot start without a model document');
    }
    const loaded = this.loadDocument(model);
    return loaded.kind === 'tree'
      ? {
          kind: 'tree',
          ...emptyScenarioCubes(loaded.model, this.options.cube),
          modelBytes: model,
          catchUpCells: 0,
        }
      : {
          kind: 'attribute',
          ...emptyAttributeCubes(loaded.document, this.options.attributeCube),
          modelBytes: model,
          catchUpCells: 0,
        };
  }

  public decode(body: Uint8Array, model?: Uint8Array): ScenarioCubesState {
    const parts = splitBase(body);
    const embedded = new Uint8Array(parts.model);
    const loaded = this.loadDocument(embedded);
    const state =
      loaded.kind === 'tree'
        ? this.decodeTree(parts, loaded.model, embedded)
        : this.decodeAttribute(parts, loaded.document, embedded);
    return model === undefined ? state : this.rebase(state, model);
  }

  private decodeTree(
    parts: BaseParts,
    stored: LoadedModel,
    embedded: Uint8Array,
  ): TreeScenarioState {
    const decoded = new Map<string, LoadedCube>();
    for (const section of parts.manifest.cubes) {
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
    return { kind: 'tree', model: stored, cubes: decoded, modelBytes: embedded, catchUpCells: 0 };
  }

  private decodeAttribute(
    parts: BaseParts,
    document: AttributeModelDocument,
    embedded: Uint8Array,
  ): AttributeScenarioState {
    const decoded = new Map<string, AttributeLoadedCube>();
    for (const section of parts.manifest.cubes) {
      const snapshot = decodeSnapshotSync(parts.cubes.get(section.cubeId) as Buffer);
      if (
        snapshot.header.cubeId !== section.cubeId ||
        !document.cubes.some((cube) => cube.id === section.cubeId)
      ) {
        throw new BaseFormatError(`the base holds cube ${section.cubeId}, which its model lacks`);
      }
      const loaded = buildAttributeLoadedCube(
        document,
        section.cubeId,
        snapshot.values,
        holdsOf(section.holds),
        this.options.attributeCube,
      );
      const { structure } = loaded;
      if (
        snapshot.header.rowIds.length !== structure.rowCount ||
        snapshot.header.weekCount !== structure.weekCount ||
        snapshot.header.rowIds.some((id, row) => id !== structure.rowIds[row]) ||
        snapshot.header.weekIds.some((id, week) => id !== structure.weekIds[week])
      ) {
        throw new BaseFormatError(
          `the values of cube ${section.cubeId} do not match its layout in the embedded model`,
        );
      }
      decoded.set(section.cubeId, loaded);
    }
    // Cubes the base lacks (none today: a base holds every cube of its model) start empty.
    const cubes = new Map<string, AttributeLoadedCube>();
    for (const cube of document.cubes) {
      cubes.set(
        cube.id,
        decoded.get(cube.id) ??
          buildAttributeLoadedCube(
            document,
            cube.id,
            undefined,
            undefined,
            this.options.attributeCube,
          ),
      );
    }
    return { kind: 'attribute', document, cubes, modelBytes: embedded, catchUpCells: 0 };
  }

  /**
   * Serialises a state as a base. `replaced` swaps in other stored values for some cubes (an
   * import writes its merged columns this way, without touching the replica's own cubes).
   */
  public encode(
    state: ScenarioCubesState,
    replaced?: ReadonlyMap<string, ReadonlyMap<string, Float64Array>>,
  ): Uint8Array {
    const sections: [string, EncodableCube][] = [...state.cubes.entries()].map(
      ([cubeId, loaded]): [string, EncodableCube] => {
        const values = replaced?.get(cubeId);
        return [cubeId, values === undefined ? loaded : { ...loaded, values }];
      },
    );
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
    const modelVersion =
      state.kind === 'tree' ? state.model.document.modelVersion : state.document.modelVersion;
    for (const [cubeId, loaded] of sections) {
      part(
        encodeSnapshotSync({
          cubeId,
          scenarioId: '0',
          modelVersion,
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
  public applyDelta(state: ScenarioCubes | ScenarioCubesState, delta: CellDelta): void {
    for (const section of delta.cubes) {
      const loaded = state.cubes.get(section.cubeId);
      if (loaded === undefined) {
        throw new BaseFormatError(`a delta names cube ${section.cubeId}, which the model lacks`);
      }
      if ('kind' in state && state.kind === 'attribute') {
        const cube = (loaded as AttributeLoadedCube).cube;
        cube.applyChanges(section.cells);
        cube.applyHoldChanges(section.holds);
      } else {
        const cube = (loaded as LoadedCube).cube;
        cube.applyEdits(section.cells);
        cube.applyHoldChanges(section.holds);
      }
    }
  }

  public rebase(state: ScenarioCubesState, model: Uint8Array | undefined): ScenarioCubesState {
    if (model === undefined) {
      return state;
    }
    const next = this.loadDocument(model);
    if (next.kind === 'tree') {
      if (state.kind !== 'tree') {
        throw new BaseFormatError(
          'a scenario on the attribute model cannot move back to the tree model',
        );
      }
      return {
        kind: 'tree',
        ...rebaseScenarioCubes(state, next.model, this.options.cube),
        modelBytes: model,
        catchUpCells: state.catchUpCells,
      };
    }
    const sources = new Map<string, CopySource>();
    for (const [cubeId, loaded] of state.cubes) {
      sources.set(
        cubeId,
        state.kind === 'tree'
          ? treeCopySource(loaded as LoadedCube)
          : attributeCopySource(loaded as AttributeLoadedCube),
      );
    }
    return {
      kind: 'attribute',
      ...rebaseAttributeCubes(sources, next.document, this.options.attributeCube),
      modelBytes: model,
      catchUpCells: state.catchUpCells,
    };
  }

  /** The loaded model of stored tree-format document bytes (see `loadDocument`). */
  public loadModel(stored: Uint8Array): LoadedModel {
    const loaded = this.loadDocument(stored);
    if (loaded.kind !== 'tree') {
      throw new BaseFormatError('the model document is in the attribute format');
    }
    return loaded.model;
  }

  /** The loaded document of stored bytes in either format, shared between states of one content. */
  public loadDocument(stored: Uint8Array): LoadedDocument {
    const key = createHash('sha1').update(stored).digest('hex');
    const cached = this.models.get(key);
    if (cached !== undefined) {
      this.models.delete(key);
      this.models.set(key, cached);
      return cached;
    }
    const raw = readDocument(stored, this.options.formats);
    const loaded: LoadedDocument =
      (raw as { format?: unknown }).format === ATTRIBUTE_MODEL_FORMAT
        ? { kind: 'attribute', document: attributeDocumentFromStored(raw) }
        : { kind: 'tree', model: indexModel(raw as ModelDocument) };
    this.models.set(key, loaded);
    while (this.models.size > (this.options.modelCacheSize ?? 4)) {
      const oldest = this.models.keys().next();
      if (oldest.done) {
        break;
      }
      this.models.delete(oldest.value);
    }
    return loaded;
  }
}

/** What `encode` needs of a cube of either kind. */
type EncodableCube = LoadedCube | AttributeLoadedCube;

/** A tree cube as the source of the rebase onto the attribute model at the conversion. */
function treeCopySource(loaded: LoadedCube): CopySource {
  return {
    rowIds: loaded.structure.rowIds,
    weekIds: weekIdsOf(loaded),
    weekCount: loaded.structure.weekCount,
    values: loaded.values,
    held: loaded.cube.heldCells(),
  };
}

/** Whether a state is on the attribute model. */
export function isAttributeState(state: ScenarioCubesState): state is AttributeScenarioState {
  return state.kind === 'attribute';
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

/**
 * Reads stored model document bytes on the calling thread, as the state machine must. Both
 * formats are read while environments move to the attribute model (tech spec §4.6).
 */
function readDocument(stored: Uint8Array, policy: FormatPolicy = ATTRIBUTE_MODEL_POLICY): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gunzipSync(stored).toString('utf8'));
  } catch {
    assertSupportedFormat('model document', undefined, policy);
    throw new BaseFormatError('the model document is not readable');
  }
  const document = parsed as Record<string, unknown> | null;
  assertSupportedFormat('model document', document?.['format'], policy);
  return document;
}
