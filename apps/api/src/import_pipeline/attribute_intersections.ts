import { ImportError, IssueLog } from '../import/report';
import {
  allocateAttributeIds,
  type AttributeModelDocument,
  type StandardAttributeDimension,
} from '../model_document/attribute_document';
import type { AttributeChange } from '../model_document/attribute_changes';
import type { DocumentCube } from '../model_document/document';
import { tupleKey } from '../model_document/loaded_model';
import { ImportRejectedError, type IntersectionsImport } from './document_imports';

/** The cube of `code` in an attribute document, or the error the tree model's import raises. */
export function requireAttributeCube(
  document: AttributeModelDocument,
  code: string,
): { cube: DocumentCube; index: number } {
  const index = document.cubes.findIndex((cube) => cube.code === code);
  const cube = document.cubes[index];
  if (cube === undefined) {
    throw new ImportError(`unknown cube "${code}"`);
  }
  return { cube, index };
}

/** The codes of a cube's dimensions, in cube order. */
export function attributeCubeDimensionCodes(
  document: AttributeModelDocument,
  cube: DocumentCube,
): string[] {
  return cube.dimensionIds.map(
    (id) => document.dimensions.find((dimension) => dimension.id === id)?.code as string,
  );
}

/**
 * Plans an intersections import on a model in the attribute format (tech spec §5): every row must
 * name one existing main item per cube dimension, once; rows whose intersection exists are not
 * an error and change nothing. The counterpart of `planIntersectionsImport` on the tree model,
 * where a row names leaf members.
 */
export function planAttributeIntersectionsImport(
  document: AttributeModelDocument,
  input: IntersectionsImport,
  cap: number,
): AttributeChange<Record<string, number>> {
  const { cube, index } = requireAttributeCube(document, input.cubeCode);
  const codes = attributeCubeDimensionCodes(document, cube);
  const itemsByCode = cube.dimensionIds.map((id) => {
    const dimension = document.dimensions.find(
      (candidate): candidate is StandardAttributeDimension =>
        candidate.kind === 'standard' && candidate.id === id,
    );
    return new Map((dimension?.mainItems.codes ?? []).map((code, row) => [code, row]));
  });
  const itemIds = cube.dimensionIds.map(
    (id) =>
      (
        document.dimensions.find(
          (candidate): candidate is StandardAttributeDimension =>
            candidate.kind === 'standard' && candidate.id === id,
        ) as StandardAttributeDimension
      ).mainItems.ids,
  );

  const unknown = new IssueLog(cap);
  const duplicates = new IssueLog(cap);
  const first = new Map<string, number>();
  const resolved: Array<{ row: number; ids: string[] }> = [];
  for (const { row, codes: rowCodes } of input.rows) {
    const ids: string[] = [];
    let valid = true;
    rowCodes.forEach((code, position) => {
      const at = itemsByCode[position]?.get(code);
      if (at === undefined) {
        unknown.add({
          file: input.file,
          row,
          column: codes[position] as string,
          reason: `unknown main item code "${code}" in dimension "${codes[position] as string}"`,
        });
        valid = false;
      } else {
        ids.push((itemIds[position] as string[])[at] as string);
      }
    });
    const key = JSON.stringify(rowCodes);
    const earlier = first.get(key);
    if (earlier === undefined) {
      first.set(key, row);
    } else {
      duplicates.add({ file: input.file, row, reason: `duplicate of row ${earlier}` });
    }
    if (valid) {
      resolved.push({ row, ids });
    }
  }
  const issues = new IssueLog(cap);
  for (const part of [unknown, duplicates]) {
    issues.addCounted(part.total, part.issues.slice(0, issues.remaining));
  }
  if (issues.hasIssues) {
    throw new ImportRejectedError(issues);
  }

  const { ids: existingIds, members } = cube.intersections;
  const existing = new Set<string>();
  for (let row = 0; row < existingIds.length; row += 1) {
    existing.add(tupleKey(members.map((column) => column[row] as string)));
  }
  const fresh = resolved.filter(({ ids }) => !existing.has(tupleKey(ids)));
  const stats = {
    rows: input.rows.length,
    intersectionsCreated: fresh.length,
    intersectionsExisting: input.rows.length - fresh.length,
  };
  if (fresh.length === 0) {
    return { result: stats, document, change: undefined };
  }
  const allocated = allocateAttributeIds(document, 'intersection', fresh.length);
  const next: DocumentCube = {
    ...cube,
    intersections: {
      ids: [...existingIds, ...allocated.ids],
      members: members.map((column, position) => [
        ...column,
        ...fresh.map(({ ids }) => ids[position] as string),
      ]),
    },
  };
  return {
    result: stats,
    document: {
      ...allocated.document,
      cubes: allocated.document.cubes.map((candidate, at) => (at === index ? next : candidate)),
    },
    change: {
      entity: 'intersection',
      entityId: cube.id,
      action: 'generate',
      summary: { cubeId: cube.id, import: true, ...stats },
    },
  };
}
