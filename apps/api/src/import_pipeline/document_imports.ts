import { ImportError, IssueLog, type ImportIssue } from '../import/report';
import { allocateIds, type DocumentCube } from '../model_document/document';
import { unchanged, type DocumentChange } from '../model_document/document_change';
import type { LoadedModel } from '../model_document/loaded_model';
import { tupleKey } from '../model_document/loaded_model';
import type { IntersectionRow } from './document_rows';

/**
 * The intersections import of a model in the tree format as one model change (design §5.5): the
 * file is validated against model document N with the checks of the SQL based import, and when
 * it is clean the result is document N+1, which `ModelChangeService.apply` freezes, validates,
 * writes and switches to. The function is pure in the model, so a change that loses the head to
 * another change simply runs again on the model that won.
 */

/** The file has issues: nothing is changed. */
export class ImportRejectedError extends Error {
  public constructor(public readonly issues: IssueLog) {
    super(`the import has ${issues.total} issue(s)`);
    this.name = 'ImportRejectedError';
  }
}

/** Merges the checks of one phase into `log` in order, each filling what is left of the cap. */
function merge(log: IssueLog, checks: readonly IssueLog[]): void {
  for (const check of checks) {
    log.addCounted(check.total, check.issues.slice(0, log.remaining));
  }
}

interface Cursor {
  /** Adds an issue to the check being built. */
  add(issue: Omit<ImportIssue, 'file'>): void;
  readonly log: IssueLog;
}

/** One check: its own log, so the checks of a phase keep the order and the cap rules of the SQL import. */
function check(file: string, cap: number): Cursor {
  const log = new IssueLog(cap);
  return { log, add: (issue) => log.add({ file, ...issue }) };
}

export interface IntersectionsImport {
  readonly cubeCode: string;
  readonly rows: readonly IntersectionRow[];
  readonly file: string;
}

/** The cube of `code`, or the error the SQL based import raises. */
export function requireCube(
  model: LoadedModel,
  code: string,
): { cube: DocumentCube; index: number } {
  const index = model.document.cubes.findIndex((cube) => cube.code === code);
  const cube = model.document.cubes[index];
  if (cube === undefined) {
    throw new ImportError(`unknown cube "${code}"`);
  }
  return { cube, index };
}

/** The codes of a cube's dimensions, in cube order. */
export function cubeDimensionCodes(model: LoadedModel, cube: DocumentCube): string[] {
  return cube.dimensionIds.map(
    (id) => model.document.dimensions[model.dimensionIndexById.get(id) as number]?.code as string,
  );
}

/**
 * Plans an intersections import on `model`: every row must name existing leaf members, once;
 * rows whose intersection exists are not an error and change nothing.
 */
export function planIntersectionsImport(
  model: LoadedModel,
  input: IntersectionsImport,
  cap: number,
): DocumentChange<Record<string, number>> {
  const { cube, index } = requireCube(model, input.cubeCode);
  const log = new IssueLog(cap);
  const dimensionIndexes = cube.dimensionIds.map(
    (id) => model.dimensionIndexById.get(id) as number,
  );
  const codes = cubeDimensionCodes(model, cube);
  const invalid = check(input.file, cap);
  const duplicates = check(input.file, cap);
  const first = new Map<string, number>();
  const resolved: Array<{ row: number; ids: string[] }> = [];
  for (const { row, codes: rowCodes } of input.rows) {
    const ids: string[] = [];
    let valid = true;
    rowCodes.forEach((code, position) => {
      const dimension = model.dimensions[dimensionIndexes[position] as number];
      const members = model.document.dimensions[dimensionIndexes[position] as number]?.members;
      const memberRow = dimension?.rowByCode.get(code);
      const dimensionCode = codes[position] as string;
      if (memberRow === undefined || members === undefined) {
        invalid.add({
          row,
          column: dimensionCode,
          reason: `unknown member code "${code}" in dimension "${dimensionCode}"`,
        });
        valid = false;
      } else if (members.parentIds[memberRow] === null) {
        invalid.add({
          row,
          column: dimensionCode,
          reason: `"${code}" is the system root of "${dimensionCode}" and cannot be part of an intersection`,
        });
        valid = false;
      } else if ((dimension?.childCount[memberRow] ?? 0) > 0) {
        invalid.add({
          row,
          column: dimensionCode,
          reason: `member "${code}" of "${dimensionCode}" is not a leaf member: intersections use leaf members only`,
        });
        valid = false;
      } else {
        ids.push(members.ids[memberRow] as string);
      }
    });
    const key = JSON.stringify(rowCodes);
    const earlier = first.get(key);
    if (earlier === undefined) {
      first.set(key, row);
    } else {
      duplicates.add({ row, reason: `duplicate of row ${earlier}` });
    }
    if (valid) {
      resolved.push({ row, ids });
    }
  }
  merge(log, [invalid.log, duplicates.log]);
  if (log.hasIssues) {
    throw new ImportRejectedError(log);
  }
  const existing = model.intersectionRowByKey[index] as ReadonlyMap<string, number>;
  const fresh = resolved.filter(({ ids }) => !existing.has(tupleKey(ids)));
  const stats = {
    rows: input.rows.length,
    intersectionsCreated: fresh.length,
    intersectionsExisting: input.rows.length - fresh.length,
  };
  if (fresh.length === 0) {
    return unchanged(model, stats);
  }
  const allocated = allocateIds(model.document, 'intersection', fresh.length);
  const next: DocumentCube = {
    ...cube,
    intersections: {
      ids: [...cube.intersections.ids, ...allocated.ids],
      members: cube.intersections.members.map((column, position) => [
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
