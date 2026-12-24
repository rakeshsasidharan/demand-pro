import type { Dimension, Member } from '@demandpro/domain';
import type { ModelChangeRecord } from '../event_log/log_types';
import type { ValueCounts } from '../event_log/value_counts';
import { ModelValidationError, NotFoundError } from '../model/errors';
import { memberAttributes, type DocumentDimension, type ModelDocument } from './document';
import type { LoadedModel } from './loaded_model';
import type { ScenarioCopy } from './scenario_copy';

/** What a change records on `MODEL/HEAD`; the service adds the user (design §5.3). */
export type ChangeEntry = Omit<ModelChangeRecord, 'user'>;

/**
 * A model change computed in memory on document N (design §13.4). `change` is undefined when
 * the request changes nothing: the model is not touched and its version stays.
 */
export interface DocumentChange<T> {
  readonly result: T;
  readonly document: ModelDocument;
  readonly change: ChangeEntry | undefined;
  /**
   * A value guard that needs the counts of the frozen scenarios (design §14.3). It runs in
   * `prepare`, before `validateTransition`, so a blocked change answers with today's message.
   */
  readonly guard?: (counts: ValueCounts) => void;
  /** A scenario the change creates. It starts empty, or as a copy of `copyFrom`. */
  readonly newScenario?: NewDocumentScenario<T>;
}

export interface NewDocumentScenario<T> {
  readonly scenarioId: string;
  readonly copyFrom?: string;
  /** For a copy: the result and the change record, once the copy knows what it copied. */
  readonly complete?: (copied: ScenarioCopy) => { result: T; change: ChangeEntry };
}

/** A change that leaves the model as it is and answers `result`. */
export function unchanged<T>(model: LoadedModel, result: T): DocumentChange<T> {
  return { result, document: model.document, change: undefined };
}

/** `{ field: { from, to } }` for the fields whose value differs, as the change log records it. */
export function diffFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      changes[key] = { from: before[key] ?? null, to: after[key] ?? null };
    }
  }
  return changes;
}

/** The index of a dimension in the document, or a 404 as today. */
export function dimensionIndexOf(model: LoadedModel, dimensionId: string): number {
  const index = model.dimensionIndexById.get(dimensionId);
  if (index === undefined) {
    throw new NotFoundError('Dimension', dimensionId);
  }
  return index;
}

/** A standard dimension; the time dimension is generated from the time configuration. */
export function standardDimension(
  model: LoadedModel,
  dimensionId: string,
  message = 'The time dimension is generated from the time configuration and cannot be edited here',
): { index: number; dimension: DocumentDimension } {
  const index = dimensionIndexOf(model, dimensionId);
  const dimension = model.document.dimensions[index] as DocumentDimension;
  if (dimension.kind === 'time') {
    throw new ModelValidationError(message);
  }
  return { index, dimension };
}

/** A dimension as the API answers it: levels ordered top to leaf. */
export function dimensionView(dimension: DocumentDimension): Dimension {
  return {
    id: dimension.id,
    code: dimension.code,
    name: dimension.name,
    kind: dimension.kind,
    levels: [...dimension.levels]
      .sort((a, b) => a.depth - b.depth)
      .map((level) => ({ id: level.id, name: level.name, depth: level.depth })),
  };
}

/** One member as the API answers it. `isLeaf` is derived: a member with no children. */
export function memberView(dimension: DocumentDimension, row: number): Member {
  const { members } = dimension;
  const id = members.ids[row] as string;
  const parentId = members.parentIds[row] ?? null;
  const attributes = memberAttributes(members, row);
  return {
    id,
    dimensionId: dimension.id,
    code: members.codes[row] as string,
    name: members.names[row] as string,
    ...(parentId === null ? {} : { parentId }),
    levelId: members.levelIds[row] ?? '',
    sortOrder: members.sortOrders[row] as number,
    isLeaf: !members.parentIds.includes(id),
    ...(attributes === undefined ? {} : { attributes }),
  };
}

/** The document with one dimension replaced; nothing else is copied. */
export function withDimension(
  document: ModelDocument,
  index: number,
  dimension: DocumentDimension,
): ModelDocument {
  return {
    ...document,
    dimensions: document.dimensions.map((existing, at) => (at === index ? dimension : existing)),
  };
}
