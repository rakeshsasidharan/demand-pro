import type { AttributeValue, DimensionLevel } from '@demandpro/domain';
import { ImportError, IssueLog, type ImportIssue } from '../import/report';
import {
  allocateIds,
  memberAttributes,
  type DocumentCube,
  type DocumentDimension,
} from '../model_document/document';
import { unchanged, type DocumentChange } from '../model_document/document_change';
import type { LoadedModel } from '../model_document/loaded_model';
import { copyColumns, setAttributes } from '../model_document/member_changes';
import { tupleKey } from '../model_document/loaded_model';
import type { IntersectionRow, LevelRow, MemberRow } from './document_rows';

/**
 * Members and intersections imports as one model change each (design §5.5): the file is
 * validated against model document N with the checks of the SQL based import, and when it is
 * clean the result is document N+1, which `ModelChangeService.apply` freezes, validates,
 * writes and switches to. Both functions are pure in the model, so a change that loses the
 * head to another change simply runs again on the model that won.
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

const TIME_REFUSED = (dimension: string): string =>
  `dimension "${dimension}" is the time dimension: its periods are generated, not imported`;

function dimensionsByCode(
  model: LoadedModel,
): Map<string, { index: number; dimension: DocumentDimension }> {
  return new Map(
    model.document.dimensions.map((dimension, index) => [dimension.code, { index, dimension }]),
  );
}

export interface MembersImport {
  readonly levels: readonly LevelRow[];
  readonly members: readonly MemberRow[];
  readonly levelsFile: string;
  readonly membersFile: string;
}

function levelChecks(
  model: LoadedModel,
  rows: readonly LevelRow[],
  file: string,
  cap: number,
): IssueLog[] {
  const byCode = dimensionsByCode(model);
  const unknown = check(file, cap);
  const listed = check(file, cap);
  const named = check(file, cap);
  const conflicting = check(file, cap);
  const firstByDepth = new Map<string, number>();
  for (const level of rows) {
    const known = byCode.get(level.dimension);
    if (known === undefined || known.dimension.kind === 'time') {
      unknown.add({
        row: level.row,
        column: 'dimension_code',
        reason:
          known === undefined
            ? `unknown dimension code "${level.dimension}"`
            : TIME_REFUSED(level.dimension),
      });
    }
    const depthKey = `${level.dimension}\u0000${level.depth}`;
    const firstDepthRow = firstByDepth.get(depthKey);
    if (firstDepthRow === undefined) {
      firstByDepth.set(depthKey, level.row);
    } else {
      listed.add({
        row: level.row,
        column: 'depth',
        reason: `level depth ${level.depth} of "${level.dimension}" is already listed on row ${firstDepthRow}`,
      });
    }
  }
  // A name listed earlier at another depth: report the earliest such row.
  const namesSeen = new Map<string, LevelRow[]>();
  for (const level of rows) {
    const key = `${level.dimension}\u0000${level.name}`;
    const earlier = (namesSeen.get(key) ?? []).find((other) => other.depth !== level.depth);
    if (earlier !== undefined) {
      named.add({
        row: level.row,
        column: 'name',
        reason: `level name "${level.name}" of "${level.dimension}" is already used at depth ${earlier.depth} on row ${earlier.row}`,
      });
    }
    const list = namesSeen.get(key) ?? [];
    list.push(level);
    namesSeen.set(key, list);
  }
  for (const level of rows) {
    const known = byCode.get(level.dimension);
    if (known === undefined) {
      continue;
    }
    const sameDepth = known.dimension.levels.find(
      (existing) => existing.depth === level.depth && existing.name !== level.name,
    );
    const sameName = known.dimension.levels.find(
      (existing) => existing.name === level.name && existing.depth !== level.depth,
    );
    if (sameDepth !== undefined || sameName !== undefined) {
      conflicting.add({
        row: level.row,
        column: 'name',
        reason:
          sameDepth !== undefined
            ? `depth ${level.depth} of "${level.dimension}" is already named "${sameDepth.name}"`
            : `level name "${level.name}" of "${level.dimension}" is already used at depth ${sameName?.depth}`,
      });
    }
  }
  return [unknown.log, listed.log, named.log, conflicting.log];
}

/** The member ids that appear in the intersections of any cube. */
function membersInIntersections(model: LoadedModel): Set<string> {
  const used = new Set<string>();
  for (const cube of model.document.cubes) {
    for (const column of cube.intersections.members) {
      for (const id of column) {
        used.add(id);
      }
    }
  }
  return used;
}

function memberChecks(
  model: LoadedModel,
  levels: readonly LevelRow[],
  rows: readonly MemberRow[],
  file: string,
  cap: number,
): IssueLog[] {
  const byCode = dimensionsByCode(model);
  const unknown = check(file, cap);
  const reserved = check(file, cap);
  const duplicates = check(file, cap);
  const orphans = check(file, cap);
  const cycles = check(file, cap);
  const noLevel = check(file, cap);
  const wrongDepth = check(file, cap);
  const childrenLevel = check(file, cap);
  const intersectionParent = check(file, cap);

  const firstOf = new Map<string, MemberRow>();
  for (const member of rows) {
    const key = `${member.dimension}\u0000${member.code}`;
    if (!firstOf.has(key)) {
      firstOf.set(key, member);
    }
  }
  const fileLevelDepths = new Set(levels.map((level) => `${level.dimension}\u0000${level.depth}`));
  const used = membersInIntersections(model);

  for (const member of rows) {
    const known = byCode.get(member.dimension);
    if (known === undefined || known.dimension.kind === 'time') {
      unknown.add({
        row: member.row,
        column: 'dimension_code',
        reason:
          known === undefined
            ? `unknown dimension code "${member.dimension}"`
            : TIME_REFUSED(member.dimension),
      });
    }
  }
  for (const member of rows) {
    if (member.code === 'ALL') {
      reserved.add({
        row: member.row,
        column: 'code',
        reason: 'the code "ALL" is reserved for the system root of each dimension',
      });
    }
  }
  for (const member of rows) {
    const first = firstOf.get(`${member.dimension}\u0000${member.code}`) as MemberRow;
    if (first.row !== member.row) {
      duplicates.add({
        row: member.row,
        column: 'code',
        reason: `member "${member.code}" of "${member.dimension}" is already listed on row ${first.row}`,
      });
    }
  }
  for (const member of rows) {
    if (member.parent === null || member.parent === member.code) {
      continue;
    }
    if (firstOf.has(`${member.dimension}\u0000${member.parent}`)) {
      continue;
    }
    const known = byCode.get(member.dimension);
    const parentRow =
      known === undefined ? undefined : model.dimensions[known.index]?.rowByCode.get(member.parent);
    const isRoot = known?.dimension.members.parentIds[parentRow ?? -1] === null;
    if (parentRow === undefined || isRoot) {
      orphans.add({
        row: member.row,
        column: 'parent_code',
        reason: `orphan: parent "${member.parent}" is not in the file and not in dimension "${member.dimension}"`,
      });
    }
  }
  for (const member of rows) {
    if (member.parent === null) {
      continue;
    }
    // Follow the parents inside the file; a walk that returns to the member is a cycle.
    let current: string | null = member.parent;
    for (let steps = 1; steps <= rows.length && current !== null; steps += 1) {
      if (current === member.code) {
        cycles.add({
          row: member.row,
          column: 'parent_code',
          reason: `cycle: following the parents of "${member.code}" leads back to it`,
        });
        break;
      }
      current = firstOf.get(`${member.dimension}\u0000${current}`)?.parent ?? null;
    }
  }
  for (const member of rows) {
    const known = byCode.get(member.dimension);
    if (known === undefined) {
      continue;
    }
    const hasLevel =
      known.dimension.levels.some((level) => level.depth === member.depth) ||
      fileLevelDepths.has(`${member.dimension}\u0000${member.depth}`);
    if (!hasLevel) {
      noLevel.add({
        row: member.row,
        column: 'depth',
        reason: `no level is defined at depth ${member.depth} of dimension "${member.dimension}"`,
      });
    }
  }
  for (const member of rows) {
    const parentDepth = depthOfParent(model, byCode, firstOf, member);
    if (parentDepth !== undefined && member.depth !== parentDepth + 1) {
      wrongDepth.add({
        row: member.row,
        column: 'depth',
        reason:
          parentDepth === -1
            ? `depth ${member.depth} is wrong for a member without a parent: it must be 0`
            : `depth ${member.depth} is wrong: its parent "${member.parent}" is at depth ${parentDepth}, so it must be ${parentDepth + 1}`,
      });
    }
  }
  for (const member of rows) {
    const known = byCode.get(member.dimension);
    if (known === undefined) {
      continue;
    }
    const dimension = model.dimensions[known.index];
    const row = dimension?.rowByCode.get(member.code);
    if (row === undefined || (dimension?.childCount[row] ?? 0) === 0) {
      continue;
    }
    const levelId = known.dimension.members.levelIds[row];
    const level = known.dimension.levels.find((candidate) => candidate.id === levelId);
    if (level !== undefined && level.depth !== member.depth) {
      childrenLevel.add({
        row: member.row,
        column: 'depth',
        reason: `member "${member.code}" has children, so its level cannot change`,
      });
    }
  }
  for (const member of rows) {
    const known = member.parent === null ? undefined : byCode.get(member.dimension);
    if (known === undefined || member.parent === null) {
      continue;
    }
    const dimension = model.dimensions[known.index];
    const parentRow = dimension?.rowByCode.get(member.parent);
    if (parentRow === undefined) {
      continue;
    }
    const { members } = known.dimension;
    const parentId = members.ids[parentRow] as string;
    const ownRow = dimension?.rowByCode.get(member.code);
    const alreadyChild = ownRow !== undefined && members.parentIds[ownRow] === parentId;
    if (!alreadyChild && used.has(parentId)) {
      intersectionParent.add({
        row: member.row,
        column: 'parent_code',
        reason: `parent "${member.parent}" is used by intersections and cannot get children`,
      });
    }
  }
  return [
    unknown.log,
    reserved.log,
    duplicates.log,
    orphans.log,
    cycles.log,
    noLevel.log,
    wrongDepth.log,
    childrenLevel.log,
    intersectionParent.log,
  ];
}

/**
 * The depth of a member's parent: -1 without a parent, the depth of the parent's first row in the
 * file, or of its level in the model. Undefined when it cannot be told (the parent is the system
 * root, or unknown), which the orphan check reports.
 */
function depthOfParent(
  model: LoadedModel,
  byCode: ReadonlyMap<string, { index: number; dimension: DocumentDimension }>,
  firstOf: ReadonlyMap<string, MemberRow>,
  member: MemberRow,
): number | undefined {
  if (member.parent === null) {
    return -1;
  }
  const inFile = firstOf.get(`${member.dimension}\u0000${member.parent}`);
  if (inFile !== undefined) {
    return inFile.depth;
  }
  const known = byCode.get(member.dimension);
  const row =
    known === undefined ? undefined : model.dimensions[known.index]?.rowByCode.get(member.parent);
  if (known === undefined || row === undefined) {
    return undefined;
  }
  const levelId = known.dimension.members.levelIds[row];
  return known.dimension.levels.find((level) => level.id === levelId)?.depth;
}

const sameAttributes = (
  a: Readonly<Record<string, AttributeValue>> | undefined,
  b: Readonly<Record<string, AttributeValue>> | undefined,
): boolean => {
  const normal = (value: Readonly<Record<string, AttributeValue>> | undefined): string =>
    JSON.stringify(
      Object.entries(value ?? {})
        .filter(([, entry]) => entry !== null)
        .sort(([x], [y]) => (x < y ? -1 : 1)),
    );
  return normal(a) === normal(b);
};

/**
 * Plans a members import on `model`: the issues when the files are wrong, else document N+1
 * (levels first, then members level by level so a parent exists before its children).
 */
export function planMembersImport(
  model: LoadedModel,
  input: MembersImport,
  cap: number,
): DocumentChange<Record<string, number>> {
  const log = new IssueLog(cap);
  merge(log, levelChecks(model, input.levels, input.levelsFile, cap));
  merge(log, memberChecks(model, input.levels, input.members, input.membersFile, cap));
  if (log.hasIssues) {
    throw new ImportRejectedError(log);
  }
  const byCode = dimensionsByCode(model);
  let document = model.document;
  const dimensions = [...document.dimensions];
  const touched = new Set<number>();

  // Levels: the first row of each (dimension, depth) that the dimension lacks, by dimension code then depth.
  const wanted = new Map<string, LevelRow>();
  for (const level of input.levels) {
    const key = `${level.dimension}\u0000${level.depth}`;
    if (!wanted.has(key)) {
      wanted.set(key, level);
    }
  }
  const newLevels = [...wanted.values()]
    .filter((level) => {
      const known = byCode.get(level.dimension) as { dimension: DocumentDimension };
      return !known.dimension.levels.some((existing) => existing.depth === level.depth);
    })
    .sort((a, b) =>
      a.dimension === b.dimension ? a.depth - b.depth : a.dimension < b.dimension ? -1 : 1,
    );
  const levelIds = allocateIds(document, 'level', newLevels.length);
  document = levelIds.document;
  newLevels.forEach((level, at) => {
    const known = byCode.get(level.dimension) as { index: number };
    const current = dimensions[known.index] as DocumentDimension;
    const added: DimensionLevel = {
      id: levelIds.ids[at] as string,
      name: level.name,
      depth: level.depth,
    };
    dimensions[known.index] = { ...current, levels: [...current.levels, added] };
    touched.add(known.index);
  });

  // Members, one depth at a time.
  const columns = new Map<number, ReturnType<typeof copyColumns>>();
  const columnsOf = (index: number): ReturnType<typeof copyColumns> => {
    let copy = columns.get(index);
    if (copy === undefined) {
      copy = copyColumns((dimensions[index] as DocumentDimension).members);
      columns.set(index, copy);
    }
    return copy;
  };
  const rowOfCode = new Map<number, Map<string, number>>();
  const rowsOf = (index: number): Map<string, number> => {
    let rows = rowOfCode.get(index);
    if (rows === undefined) {
      rows = new Map(
        (dimensions[index] as DocumentDimension).members.codes.map((code, row) => [code, row]),
      );
      rowOfCode.set(index, rows);
    }
    return rows;
  };
  const created = input.members.filter(
    (member) => !rowsOf((byCode.get(member.dimension) as { index: number }).index).has(member.code),
  );
  const ids = allocateIds(document, 'member', created.length);
  document = ids.document;
  let nextId = 0;
  let membersCreated = 0;
  let membersUpdated = 0;
  const depths = [...new Set(input.members.map((member) => member.depth))].sort((a, b) => a - b);
  for (const depth of depths) {
    for (const member of input.members.filter((candidate) => candidate.depth === depth)) {
      const known = byCode.get(member.dimension) as { index: number };
      const dimension = dimensions[known.index] as DocumentDimension;
      const level = dimension.levels.find(
        (candidate) => candidate.depth === depth,
      ) as DimensionLevel;
      const rows = rowsOf(known.index);
      const parentRow = rows.get(member.parent ?? 'ALL');
      if (parentRow === undefined) {
        continue;
      }
      const target = columnsOf(known.index);
      const parentId = target.ids[parentRow] as string;
      const existing = rows.get(member.code);
      if (existing === undefined) {
        const row = target.ids.length;
        target.ids.push(ids.ids[nextId] as string);
        nextId += 1;
        target.codes.push(member.code);
        target.names.push(member.name);
        target.parentIds.push(parentId);
        target.levelIds.push(level.id);
        target.sortOrders.push(member.sortOrder);
        for (const column of Object.values(target.attributes)) {
          column.push(null);
        }
        setAttributes(target, row, member.attributes);
        rows.set(member.code, row);
        membersCreated += 1;
        touched.add(known.index);
        continue;
      }
      const differs =
        target.names[existing] !== member.name ||
        target.parentIds[existing] !== parentId ||
        target.levelIds[existing] !== level.id ||
        target.sortOrders[existing] !== member.sortOrder ||
        !sameAttributes(memberAttributes(target, existing), member.attributes);
      if (differs) {
        target.names[existing] = member.name;
        target.parentIds[existing] = parentId;
        target.levelIds[existing] = level.id;
        target.sortOrders[existing] = member.sortOrder;
        setAttributes(target, existing, member.attributes);
        membersUpdated += 1;
        touched.add(known.index);
      }
    }
  }
  for (const [index, copy] of columns) {
    dimensions[index] = { ...(dimensions[index] as DocumentDimension), members: copy };
  }
  const stats = {
    levelRows: input.levels.length,
    memberRows: input.members.length,
    levelsCreated: newLevels.length,
    membersCreated,
    membersUpdated,
    membersUnchanged: input.members.length - membersCreated - membersUpdated,
  };
  if (newLevels.length + membersCreated + membersUpdated === 0) {
    return unchanged(model, stats);
  }
  return {
    result: stats,
    document: { ...document, dimensions },
    change: {
      entity: 'member',
      entityId: null,
      action: 'update',
      summary: { import: true, ...stats },
    },
  };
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
