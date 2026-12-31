import { LruCache } from '../cube/lru';
import { ModelConvertedError } from '../model/errors';
import {
  ATTRIBUTE_MODEL_FORMAT,
  decodeAnyDocument,
  isAttributeDocument,
  type AnyModelDocument,
  type AttributeModelDocument,
} from './attribute_document';
import { decodeDocument, type ModelDocument } from './document';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { UnsupportedFormatError, type FormatPolicy } from '../event_log/stored_format';

/** Where one member sits in its dimension's columns. */
export interface MemberRef {
  readonly dimensionIndex: number;
  readonly row: number;
}

export interface DimensionIndex {
  /** Member id → row. */
  readonly rowById: ReadonlyMap<string, number>;
  /** Member code → row. */
  readonly rowByCode: ReadonlyMap<string, number>;
  /** Member row → number of children. A member with none is a leaf. */
  readonly childCount: readonly number[];
  /** Level id → depth. */
  readonly depthByLevel: ReadonlyMap<string, number>;
  /** Row of the root, or -1 when the dimension has none. */
  readonly rootRow: number;
}

/** A document with the indexes derived on load (design §13.2: never stored). */
export interface LoadedModel {
  readonly document: ModelDocument;
  readonly dimensionIndexById: ReadonlyMap<string, number>;
  readonly dimensions: readonly DimensionIndex[];
  /** Member id → where it is. Ids are unique across the model. */
  readonly memberById: ReadonlyMap<string, MemberRef>;
  readonly cubeById: ReadonlyMap<string, number>;
  readonly measureById: ReadonlyMap<string, number>;
  /**
   * Per cube: member-tuple key → intersection row. Built on first use and then kept: only edits
   * and imports look intersections up, and the 50k–300k tuple keys are the dearest part of a load.
   */
  readonly intersectionRowByKey: readonly ReadonlyMap<string, number>[];
  /** Intersection id → cube index. Built on first use, like `intersectionRowByKey`. */
  readonly intersectionCube: ReadonlyMap<string, number>;
}

/** The key of one intersection's member tuple. Ids hold no `|`, so the key is unambiguous. */
export function tupleKey(members: readonly string[]): string {
  return members.join('|');
}

/** Builds the indexes. It trusts the column lengths: run `validateDocument` first on new documents. */
export function indexModel(document: ModelDocument): LoadedModel {
  const dimensionIndexById = new Map<string, number>();
  const memberById = new Map<string, MemberRef>();
  const dimensions = document.dimensions.map((dimension, dimensionIndex): DimensionIndex => {
    dimensionIndexById.set(dimension.id, dimensionIndex);
    const { members } = dimension;
    const rowById = new Map<string, number>();
    const rowByCode = new Map<string, number>();
    const childCount = new Array<number>(members.ids.length).fill(0);
    let rootRow = -1;
    for (let row = 0; row < members.ids.length; row += 1) {
      const id = members.ids[row] as string;
      rowById.set(id, row);
      rowByCode.set(members.codes[row] as string, row);
      memberById.set(id, { dimensionIndex, row });
      if (members.parentIds[row] === null && rootRow === -1) {
        rootRow = row;
      }
    }
    for (const parentId of members.parentIds) {
      const parentRow = parentId === null ? undefined : rowById.get(parentId);
      if (parentRow !== undefined) {
        childCount[parentRow] = (childCount[parentRow] ?? 0) + 1;
      }
    }
    return {
      rowById,
      rowByCode,
      childCount,
      depthByLevel: new Map(dimension.levels.map((level) => [level.id, level.depth])),
      rootRow,
    };
  });

  const lazy = memoised(() => {
    const intersectionCube = new Map<string, number>();
    const intersectionRowByKey = document.cubes.map((cube, cubeIndex) => {
      const rows = new Map<string, number>();
      const { ids, members } = cube.intersections;
      for (let row = 0; row < ids.length; row += 1) {
        intersectionCube.set(ids[row] as string, cubeIndex);
        rows.set(tupleKey(members.map((column) => column[row] as string)), row);
      }
      return rows;
    });
    return { intersectionCube, intersectionRowByKey };
  });

  return {
    document,
    dimensionIndexById,
    dimensions,
    memberById,
    cubeById: new Map(document.cubes.map((cube, index) => [cube.id, index])),
    measureById: new Map(document.measures.map((measure, index) => [measure.id, index])),
    get intersectionRowByKey() {
      return lazy().intersectionRowByKey;
    },
    get intersectionCube() {
      return lazy().intersectionCube;
    },
  };
}

function memoised<T>(build: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= build());
}

/** Whether a member has no children. */
export function isLeaf(model: LoadedModel, dimensionIndex: number, row: number): boolean {
  return (model.dimensions[dimensionIndex]?.childCount[row] ?? 0) === 0;
}

/** Fetches `key`, gunzips, parses and indexes: the load of design §13.1. */
export async function loadModel(
  blobs: BlobStore,
  key: string,
  policy?: FormatPolicy,
): Promise<LoadedModel> {
  const stored = await blobs.get(key);
  if (stored === undefined) {
    throw new ModelDocumentMissingError(key);
  }
  return indexModel(await decodeDocument(`model document ${key}`, stored, policy));
}

/**
 * The scenario ids of a stored model document in either format (tech spec §4.6): what the jobs
 * that walk every scenario (garbage collection, the DR bundle) read of the head model.
 */
export async function loadScenarioIds(blobs: BlobStore, key: string): Promise<string[]> {
  const stored = await blobs.get(key);
  if (stored === undefined) {
    throw new ModelDocumentMissingError(key);
  }
  const document = await decodeAnyDocument(`model document ${key}`, stored);
  return document.scenarios.map((scenario) => scenario.id);
}

/**
 * The tree model a request reads, or `409 model_converted` when the head is already in the
 * attribute format: the tree loader refuses that format, and the request is one of the tree
 * model's routes that the attribute model does not serve.
 */
export async function treeModelOf(
  loading: Promise<LoadedModel>,
  what?: string,
): Promise<LoadedModel> {
  try {
    return await loading;
  } catch (error) {
    if (error instanceof UnsupportedFormatError && error.found === ATTRIBUTE_MODEL_FORMAT) {
      throw new ModelConvertedError(what);
    }
    throw error;
  }
}

/** The head model document in either format, as `HeadDocuments.current` reads it. */
export interface HeadDocument {
  readonly version: number;
  readonly key: string;
  readonly document: AnyModelDocument;
}

/**
 * The model document `MODEL/HEAD` names, in either format (tech spec §4.6), decoded once per
 * document key. A document is immutable, so an entry never goes stale. The routes that serve
 * both formats while environments are converted read the head's format here.
 */
export class HeadDocuments {
  private readonly byKey: LruCache<string, Promise<AnyModelDocument>>;

  public constructor(
    private readonly log: LogStore,
    private readonly blobs: BlobStore,
    capacity = 4,
  ) {
    this.byKey = new LruCache(capacity);
  }

  /** The head document, or undefined when the head names none yet (an empty environment). */
  public async current(): Promise<HeadDocument | undefined> {
    const head = await this.log.modelHead();
    if (head.modelKey === undefined) {
      return undefined;
    }
    return { version: head.version, key: head.modelKey, document: await this.at(head.modelKey) };
  }

  /** Whether the head is in the attribute format. An empty environment is not. */
  public async isAttributeHead(): Promise<boolean> {
    const head = await this.current();
    return head !== undefined && isAttributeDocument(head.document);
  }

  /** The document stored under `key`. Concurrent callers share one fetch. */
  public at(key: string): Promise<AnyModelDocument> {
    const cached = this.byKey.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const loading = this.blobs.get(key).then((stored) => {
      if (stored === undefined) {
        throw new ModelDocumentMissingError(key);
      }
      return decodeAnyDocument(`model document ${key}`, stored);
    });
    this.byKey.set(key, loading);
    loading.catch(() => {
      if (this.byKey.get(key) === loading) {
        this.byKey.deleteWhere((_, candidate) => candidate === key);
      }
    });
    return loading;
  }

  /** Keeps a document this instance just wrote, so the next request does not fetch it. */
  public put(key: string, document: AttributeModelDocument): void {
    this.byKey.set(key, Promise.resolve(document));
  }
}

/** The object named by the log or `MODEL/HEAD` is not in the store: the stores disagree. */
export class ModelDocumentMissingError extends Error {
  public constructor(public readonly key: string) {
    super(`model document ${key} does not exist`);
    this.name = 'ModelDocumentMissingError';
  }
}

/**
 * Loaded models by model version. A document is immutable, so a version's entry never goes
 * stale. The newest versions stay; an instance passes older ones only while catching up.
 */
export class ModelCache {
  private readonly byVersion = new Map<number, Promise<LoadedModel>>();

  public constructor(
    private readonly blobs: BlobStore,
    private readonly capacity = 8,
    private readonly policy?: FormatPolicy,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError('capacity must be a positive integer');
    }
  }

  /** The model of `version`, fetched from `key` once. Concurrent callers share one fetch. */
  public get(version: number, key: string): Promise<LoadedModel> {
    const cached = this.byVersion.get(version);
    if (cached !== undefined) {
      this.byVersion.delete(version);
      this.byVersion.set(version, cached);
      return cached;
    }
    const loading = loadModel(this.blobs, key, this.policy).then((model) => {
      if (model.document.modelVersion !== version) {
        throw new Error(
          `model document ${key} is version ${String(model.document.modelVersion)}, not ${String(version)}`,
        );
      }
      return model;
    });
    this.byVersion.set(version, loading);
    loading.catch(() => {
      if (this.byVersion.get(version) === loading) {
        this.byVersion.delete(version);
      }
    });
    while (this.byVersion.size > this.capacity) {
      const oldest = this.byVersion.keys().next();
      if (oldest.done) {
        break;
      }
      this.byVersion.delete(oldest.value);
    }
    return loading;
  }

  /** Stores a model this instance just wrote, so the next request does not fetch it. */
  public put(model: LoadedModel): void {
    this.byVersion.set(model.document.modelVersion, Promise.resolve(model));
    while (this.byVersion.size > this.capacity) {
      const oldest = this.byVersion.keys().next();
      if (oldest.done) {
        break;
      }
      this.byVersion.delete(oldest.value);
    }
  }
}
