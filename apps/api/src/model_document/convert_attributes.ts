import {
  BLANK_VALUE_CODE,
  MAIN_ITEM_ATTRIBUTE_CODE,
  MAX_WORKSHEET_ROW_ATTRIBUTES,
  codeFromName,
  type AttributeMeasure,
  type AttributeWorksheet,
  type LegacyScope,
  type MeasureDefinition,
  type PathStep,
  type Worksheet,
} from '@demandpro/domain';
import {
  ATTRIBUTE_MODEL_FORMAT,
  TIME_LEVELS,
  type AnyModelDocument,
  type AttributeDocumentDimension,
  type AttributeModelDocument,
  type DocumentAttribute,
  type StandardAttributeDimension,
  type TimeAttributeDimension,
} from './attribute_document';
import type { DocumentDimension, ModelDocument } from './document';
import { isAttributeDocument } from './attribute_document';

/** What the conversion did, for the change's `summary` (tech spec §4.6). */
export interface ConversionReport {
  /** Worksheets cut to the first 10 row attributes. */
  readonly cutWorksheets: string[];
  /** Slicer dimensions dropped, per worksheet: those dimensions now total over all main items. */
  readonly droppedSlicers: { worksheet: string; dimensions: string[] }[];
  /** Measures that had `editableLevels`. */
  readonly measuresWithEditableLevels: string[];
  /** Attributes of non-leaf members, dropped because values have no attributes (D27). */
  readonly droppedNonLeafAttributes: { dimension: string; attribute: string; members: number }[];
}

export interface Conversion {
  readonly document: AttributeModelDocument;
  readonly report: ConversionReport;
}

/** The text a free-form attribute value becomes a value description from. */
function valueText(value: string | number | boolean): string {
  return String(value);
}

/** A unique code in `taken`: `code`, else `code-2`, `code-3`… in order of first need. */
function uniqueCode(code: string, taken: Set<string>): string {
  let candidate = code;
  for (let n = 2; taken.has(candidate); n += 1) {
    candidate = `${code}-${String(n)}`;
  }
  taken.add(candidate);
  return candidate;
}

class Counter {
  public constructor(private next: number) {}
  public take(): string {
    const id = this.next;
    this.next += 1;
    return String(id);
  }
  public get value(): number {
    return this.next;
  }
}

/** A value list being built: values by text, in the order they first appear. */
class ValueList {
  public readonly ids: string[] = [];
  public readonly codes: string[] = [];
  public readonly descriptions: string[] = [];
  private readonly byText = new Map<string, number>();
  private readonly takenCodes = new Set<string>([BLANK_VALUE_CODE]);

  public constructor(private readonly newId: () => string) {}

  /** The position of the value for `text`, adding it on first sight. */
  public position(text: string): number {
    const found = this.byText.get(text);
    if (found !== undefined) {
      return found;
    }
    const at = this.ids.length;
    this.ids.push(this.newId());
    this.codes.push(uniqueCode(codeFromName(text) || 'VALUE', this.takenCodes));
    this.descriptions.push(text);
    this.byText.set(text, at);
    return at;
  }

  /** Adds the blank value last and returns the list. */
  public finish(attribute: { id: string; code: string; name: string }): DocumentAttribute {
    this.ids.push(this.newId());
    this.codes.push(BLANK_VALUE_CODE);
    this.descriptions.push(BLANK_VALUE_CODE);
    return {
      ...attribute,
      values: {
        ids: this.ids,
        codes: this.codes,
        descriptions: this.descriptions,
        sortOrders: this.ids.map((_, at) => at),
      },
    };
  }

  public get blankPosition(): number {
    return this.ids.length;
  }
}

interface ConvertedDimension {
  dimension: StandardAttributeDimension;
  /** Level attribute ids top to bottom, then the main item's: what a worksheet row list becomes. */
  rowAttributeIds: string[];
  levelCount: number;
}

/**
 * Converts a tree model once (D31, tech spec §4.6). A document already in the attribute format
 * is returned as it is: the conversion is a no-op the second time.
 */
export function convertToAttributes(document: AnyModelDocument): Conversion {
  if (isAttributeDocument(document)) {
    return {
      document,
      report: {
        cutWorksheets: [],
        droppedSlicers: [],
        measuresWithEditableLevels: [],
        droppedNonLeafAttributes: [],
      },
    };
  }
  const report: ConversionReport = {
    cutWorksheets: [],
    droppedSlicers: [],
    measuresWithEditableLevels: [],
    droppedNonLeafAttributes: [],
  };
  const attributeIds = new Counter(1);
  const valueIds = new Counter(1);
  const legacyScopes: LegacyScope[] = [];
  const converted = new Map<string, ConvertedDimension>();
  const dimensions: AttributeDocumentDimension[] = document.dimensions.map((dimension) => {
    if (dimension.kind === 'time') {
      return convertTime(dimension);
    }
    const result = convertStandard(dimension, attributeIds, valueIds, legacyScopes, report);
    converted.set(dimension.id, result);
    return result.dimension;
  });

  const measures: AttributeMeasure[] = document.measures.map((measure: MeasureDefinition) => {
    const { editableLevels, ...rest } = measure;
    if (editableLevels !== undefined) {
      report.measuresWithEditableLevels.push(measure.code);
    }
    return rest;
  });
  const worksheets = document.worksheets.map((worksheet) =>
    convertWorksheet(worksheet, document, converted, report),
  );

  const { nextId } = document;
  return {
    document: {
      format: ATTRIBUTE_MODEL_FORMAT,
      modelVersion: document.modelVersion,
      nextId: {
        dimension: nextId.dimension,
        attribute: attributeIds.value,
        value: valueIds.value,
        member: nextId.member,
        cube: nextId.cube,
        intersection: nextId.intersection,
        measure: nextId.measure,
        worksheet: nextId.worksheet,
        scenario: nextId.scenario,
      },
      time: document.time,
      dimensions,
      cubes: document.cubes,
      measures,
      worksheets,
      scenarios: document.scenarios,
      legacyScopes,
    },
    report,
  };
}

function convertTime(dimension: DocumentDimension): TimeAttributeDimension {
  const { members } = dimension;
  const ids: string[] = [];
  const out: TimeAttributeDimension['members'] = {
    ids,
    codes: [],
    names: [],
    parentIds: [],
    levels: [],
    sortOrders: [],
    startDates: [],
    endDates: [],
    statuses: [],
  };
  const depthOfLevel = new Map(dimension.levels.map((level) => [level.id, level.depth]));
  members.ids.forEach((id, row) => {
    const levelId = members.levelIds[row];
    if (levelId === null || levelId === undefined) {
      return; // the system root "All" is dropped
    }
    const parentId = members.parentIds[row] ?? null;
    const parentRow = parentId === null ? -1 : members.ids.indexOf(parentId);
    const isYear = parentRow < 0 || members.levelIds[parentRow] === null;
    ids.push(id);
    out.codes.push(members.codes[row] as string);
    out.names.push(members.names[row] as string);
    out.parentIds.push(isYear ? null : parentId);
    out.levels.push(TIME_LEVELS[depthOfLevel.get(levelId) ?? 0] ?? 'week');
    out.sortOrders.push(members.sortOrders[row] as number);
    out.startDates.push(members.startDates?.[row] ?? '');
    out.endDates.push(members.endDates?.[row] ?? '');
    out.statuses.push(members.statuses?.[row] ?? 'open');
  });
  return {
    id: dimension.id,
    code: dimension.code,
    name: dimension.name,
    kind: 'time',
    members: out,
  };
}

function convertStandard(
  dimension: DocumentDimension,
  attributeIds: Counter,
  valueIds: Counter,
  legacyScopes: LegacyScope[],
  report: ConversionReport,
): ConvertedDimension {
  const { members } = dimension;
  const rowOf = new Map(members.ids.map((id, row) => [id, row]));
  const levels = [...dimension.levels].sort((a, b) => a.depth - b.depth);
  const deepest = levels.length - 1;
  const levelPosition = new Map(levels.map((level, at) => [level.id, at]));

  // Children in sort order (then document order), for depth-first walking.
  const children = new Map<string, number[]>();
  let rootRow = -1;
  members.ids.forEach((_, row) => {
    const parentId = members.parentIds[row] ?? null;
    if (parentId === null) {
      rootRow = row;
      return;
    }
    const list = children.get(parentId) ?? [];
    list.push(row);
    children.set(parentId, list);
  });
  for (const list of children.values()) {
    list.sort(
      (a, b) => (members.sortOrders[a] as number) - (members.sortOrders[b] as number) || a - b,
    );
  }
  const depthFirst: number[] = [];
  const walk = (row: number): void => {
    const own = children.get(members.ids[row] as string) ?? [];
    if (row !== rootRow) {
      depthFirst.push(row);
    }
    own.forEach(walk);
  };
  if (rootRow >= 0) {
    walk(rootRow);
  }
  const isLeaf = (row: number): boolean => !children.has(members.ids[row] as string);
  const leaves = depthFirst.filter(isLeaf);

  // Level attributes (every level above the deepest).
  const attributeCodes = new Set<string>([MAIN_ITEM_ATTRIBUTE_CODE]);
  const lists: ValueList[] = [];
  const attributes: { id: string; code: string; name: string }[] = [];
  const valueIdOf = (): string => valueIds.take();
  for (let at = 0; at < deepest; at += 1) {
    const level = levels[at] as (typeof levels)[number];
    attributes.push({
      id: attributeIds.take(),
      code: uniqueCode(codeFromName(level.name) || `LEVEL-${String(at + 1)}`, attributeCodes),
      name: level.name,
    });
    lists.push(new ValueList(valueIdOf));
  }
  // Values in depth-first order, so a value's position is where its name first appears.
  for (const row of depthFirst) {
    const at = levelPosition.get(members.levelIds[row] as string);
    if (at !== undefined && at < deepest) {
      (lists[at] as ValueList).position(members.names[row] as string);
    }
  }
  // Free-form attributes of leaf members (D27); those of non-leaf members are dropped.
  const keys = Object.keys(members.attributes);
  const attributeNames = new Set(attributes.map((attribute) => attribute.name));
  const freeForm: { key: string; name: string; code: string; list: ValueList; id: string }[] = [];
  for (const key of keys) {
    const column = members.attributes[key] as (string | number | boolean | null)[];
    const onLeaf = leaves.some((row) => column[row] !== null && column[row] !== undefined);
    const onNonLeaf = depthFirst.filter(
      (row) => !isLeaf(row) && column[row] !== null && column[row] !== undefined,
    );
    if (onNonLeaf.length > 0) {
      report.droppedNonLeafAttributes.push({
        dimension: dimension.code,
        attribute: key,
        members: onNonLeaf.length,
      });
    }
    if (!onLeaf) {
      continue;
    }
    let code = codeFromName(key) || 'ATTRIBUTE';
    if (attributeCodes.has(code)) {
      code = `${code}-ATTR`;
    }
    let name = key;
    for (let n = 2; attributeNames.has(name); n += 1) {
      name = n === 2 ? `${key} (attribute)` : `${key} (attribute ${String(n - 1)})`;
    }
    attributeNames.add(name);
    freeForm.push({
      key,
      name,
      code: uniqueCode(code, attributeCodes),
      list: new ValueList(valueIdOf),
      id: attributeIds.take(),
    });
  }
  for (const free of freeForm) {
    const column = members.attributes[free.key] as (string | number | boolean | null)[];
    for (const row of leaves) {
      const value = column[row];
      if (value !== null && value !== undefined) {
        free.list.position(valueText(value));
      }
    }
  }

  const mainItemName = (levels[deepest]?.name ?? dimension.name) || dimension.name;
  const mainItemAttributeId = attributeIds.take();

  // Main items with their values.
  const index: Record<string, Int32Array> = {};
  const allAttributes = [
    ...attributes,
    ...freeForm.map((f) => ({ id: f.id, code: f.code, name: f.name })),
  ];
  const allLists = [...lists, ...freeForm.map((f) => f.list)];
  allAttributes.forEach((attribute) => {
    index[attribute.id] = new Int32Array(leaves.length);
  });
  const ancestorValue = (leafRow: number, at: number): number => {
    const list = lists[at] as ValueList;
    for (let row: number | undefined = leafRow; row !== undefined;) {
      if (levelPosition.get(members.levelIds[row] as string) === at) {
        return list.position(members.names[row] as string);
      }
      const parentId: string | null = members.parentIds[row] ?? null;
      row = parentId === null ? undefined : rowOf.get(parentId);
    }
    return list.blankPosition;
  };
  leaves.forEach((row, item) => {
    for (let at = 0; at < deepest; at += 1) {
      (index[(attributes[at] as { id: string }).id] as Int32Array)[item] = ancestorValue(row, at);
    }
    freeForm.forEach((free) => {
      const value = (members.attributes[free.key] as (string | number | boolean | null)[])[row];
      (index[free.id] as Int32Array)[item] =
        value === null || value === undefined
          ? free.list.blankPosition
          : free.list.position(valueText(value));
    });
  });

  const documentAttributes = allAttributes.map((attribute, at) =>
    (allLists[at] as ValueList).finish(attribute),
  );
  const standard: StandardAttributeDimension = {
    id: dimension.id,
    code: dimension.code,
    name: dimension.name,
    kind: 'standard',
    mainItem: { attributeId: mainItemAttributeId, name: mainItemName },
    attributes: documentAttributes,
    mainItems: {
      ids: leaves.map((row) => members.ids[row] as string),
      codes: leaves.map((row) => members.codes[row] as string),
      names: leaves.map((row) => members.names[row] as string),
      sortOrders: leaves.map((_, at) => at),
      valueIndex: index,
    },
  };

  // Old audit scopes: every former non-leaf member and the path it became.
  const levelAttributes = documentAttributes.slice(0, deepest);
  for (const row of [...(rootRow >= 0 ? [rootRow] : []), ...depthFirst.filter((r) => !isLeaf(r))]) {
    const steps: PathStep[] = [];
    const chain: number[] = [];
    for (let current: number | undefined = row; current !== undefined;) {
      if (current !== rootRow) {
        chain.unshift(current);
      }
      const parentId: string | null = members.parentIds[current] ?? null;
      current = parentId === null ? undefined : rowOf.get(parentId);
    }
    for (const member of chain) {
      const at = levelPosition.get(members.levelIds[member] as string);
      const attribute = at === undefined ? undefined : levelAttributes[at];
      if (attribute !== undefined) {
        const list = attribute.values;
        steps.push({
          attributeId: attribute.id,
          valueId: list.ids[list.descriptions.indexOf(members.names[member] as string)] as string,
        });
      }
    }
    legacyScopes.push({
      memberId: members.ids[row] as string,
      dimensionId: dimension.id,
      path: steps,
    });
  }

  return {
    dimension: standard,
    rowAttributeIds: [...levelAttributes.map((a) => a.id), mainItemAttributeId],
    levelCount: levels.length,
  };
}

function convertWorksheet(
  worksheet: Worksheet,
  document: ModelDocument,
  converted: Map<string, ConvertedDimension>,
  report: ConversionReport,
): AttributeWorksheet {
  const rows: AttributeWorksheet['rows'] = [];
  for (const dimensionId of worksheet.rowDimensionIds) {
    const dimension = converted.get(dimensionId);
    for (const attributeId of dimension?.rowAttributeIds ?? []) {
      rows.push({ dimensionId, attributeId });
    }
  }
  const kept = rows.slice(0, MAX_WORKSHEET_ROW_ATTRIBUTES);
  if (kept.length < rows.length) {
    report.cutWorksheets.push(worksheet.name);
  }
  if (worksheet.slicerDimensionIds.length > 0) {
    report.droppedSlicers.push({
      worksheet: worksheet.name,
      dimensions: worksheet.slicerDimensionIds.map(
        (id) => document.dimensions.find((dimension) => dimension.id === id)?.code ?? id,
      ),
    });
  }
  // The first dimension's depth if it was not fully expanded, else its levels plus the next
  // dimension's depth, and so on.
  let rowDepth = 0;
  for (const dimensionId of worksheet.rowDimensionIds) {
    const depth = worksheet.defaultView.rowDepths[dimensionId] ?? 0;
    const levels = converted.get(dimensionId)?.levelCount ?? 0;
    if (depth < levels) {
      rowDepth += depth;
      break;
    }
    rowDepth += levels;
  }
  return {
    id: worksheet.id,
    name: worksheet.name,
    rows: kept,
    measureIds: worksheet.measureIds,
    horizon: worksheet.horizon,
    defaultView: {
      rowDepth: Math.min(rowDepth, kept.length),
      timeDepth: worksheet.defaultView.timeDepth,
    },
    hideNonDimensionedMeasures: worksheet.hideNonDimensionedMeasures,
  };
}

/** The change record's one-line summary: what was dropped or cut (tech spec §4.6). */
export function conversionSummary(report: ConversionReport): string {
  const parts = ['Converted the model to attribute dimensions'];
  if (report.cutWorksheets.length > 0) {
    parts.push(
      `worksheets cut to ${String(MAX_WORKSHEET_ROW_ATTRIBUTES)} row attributes: ${report.cutWorksheets.join(', ')}`,
    );
  }
  if (report.droppedSlicers.length > 0) {
    parts.push(
      `slicers dropped: ${report.droppedSlicers.map((s) => `${s.worksheet} (${s.dimensions.join(', ')})`).join('; ')}`,
    );
  }
  if (report.measuresWithEditableLevels.length > 0) {
    parts.push(
      `editable levels dropped from measures: ${report.measuresWithEditableLevels.join(', ')}`,
    );
  }
  if (report.droppedNonLeafAttributes.length > 0) {
    parts.push(
      `attributes of non-leaf members dropped: ${report.droppedNonLeafAttributes
        .map((a) => `${a.dimension}.${a.attribute} (${String(a.members)})`)
        .join(', ')}`,
    );
  }
  return parts.join('; ');
}
