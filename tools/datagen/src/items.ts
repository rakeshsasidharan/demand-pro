import { csvRow } from './csv';
import { FILES, HEADERS } from './formats';
import type { ManifestFile } from './generate';
import { FileWriter, type FixtureSink } from './sink';

/** A scalar attribute value of a member, as the generators write it. */
export type Scalar = string | number | boolean;

/** One member of a dimension tree, the source a main items file is cut from. */
export interface TreeMember {
  readonly code: string;
  readonly name: string;
  /** Empty for a child of the system root. */
  readonly parentCode: string;
  /** Zero for the top level. */
  readonly depth: number;
  /** Free-form attributes of a leaf member. */
  readonly attributes?: Readonly<Record<string, Scalar>> | undefined;
}

/** A dimension as a tree: levels from the top down, and its members in pre-order. */
export interface TreeDimension {
  readonly code: string;
  readonly name: string;
  /** Level names, top first. The deepest is the main item's name. */
  readonly levels: readonly string[];
  readonly members: readonly TreeMember[];
}

export interface ItemsAttribute {
  readonly code: string;
  readonly name: string;
  /** Whether a worksheet groups its rows by the attribute: the levels above the main item. */
  readonly worksheetRow: boolean;
}

/**
 * A value of an attribute: its code and description. For an attribute cut from a level the
 * description is the name it came from; a free-form value is its own code and description.
 */
export interface ItemsValue {
  readonly attribute: string;
  readonly code: string;
  readonly description: string;
}

export interface ItemsFile {
  /** The main item's name, for example `Server Type`. */
  readonly mainItem: string;
  readonly attributes: readonly ItemsAttribute[];
  /** `code,name` and then the attribute codes. */
  readonly header: readonly string[];
  /**
   * The value lists of every attribute, in the order the values first appear: the main items file
   * only names values these lists have (#264).
   */
  readonly values: readonly ItemsValue[];
  /** One row per main item, in depth-first order. */
  readonly rows: readonly (readonly string[])[];
}

/** Codes that cannot head an attribute column of a main items file. */
const RESERVED = new Set(['CODE', 'NAME', '@main']);

/**
 * The code rule of tech spec §4.6: upper case, every run of characters other than A–Z and 0–9
 * becomes `-`, no leading or trailing `-`. "Altos Computing" becomes `ALTOS-COMPUTING`.
 */
export function codeOf(text: string): string {
  return text
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Hands out the value codes of one attribute: one code per name, `-2`, `-3`… on a clash. */
class ValueCodes {
  private readonly byName = new Map<string, string>();
  private readonly taken = new Set<string>();

  public get names(): ReadonlyMap<string, string> {
    return this.byName;
  }

  public of(name: string): string {
    const known = this.byName.get(name);
    if (known !== undefined) {
      return known;
    }
    const base = codeOf(name) || 'VALUE';
    let code = base;
    for (let copy = 2; this.taken.has(code); copy += 1) {
      code = `${base}-${copy}`;
    }
    this.taken.add(code);
    this.byName.set(name, code);
    return code;
  }
}

/**
 * Cuts the main items file of a dimension out of its tree (tech spec §5): every leaf member is a
 * main item, every level above the deepest is an attribute whose values are the names of the
 * ancestors at that level, and every free-form attribute of the leaves is an attribute too. A
 * free-form key whose code an attribute of the levels already has is left out: it would repeat
 * that attribute. A member with no value for an attribute has a blank cell. A free-form value is
 * its own code (trimmed, as the import reads it) and is listed as a value of its attribute, since
 * the main items file adds no values.
 */
export function buildItems(dimension: TreeDimension): ItemsFile {
  const { levels, members } = dimension;
  const deepest = levels.length - 1;
  const byCode = new Map(members.map((member) => [member.code, member]));
  const levelAttributes: ItemsAttribute[] = levels.slice(0, deepest).map((name) => {
    const code = codeOf(name);
    if (code === '' || RESERVED.has(code)) {
      throw new Error(`level "${name}" of ${dimension.code} cannot be an attribute code`);
    }
    return { code, name, worksheetRow: true };
  });
  const taken = new Set(levelAttributes.map((attribute) => attribute.code));
  if (taken.size !== levelAttributes.length) {
    throw new Error(`two levels of ${dimension.code} have the same attribute code`);
  }

  const leaves = members.filter((member) => member.depth === deepest);
  const freeForm: ItemsAttribute[] = [];
  const keys: string[] = [];
  for (const leaf of leaves) {
    for (const key of Object.keys(leaf.attributes ?? {})) {
      const code = codeOf(key);
      if (code === '' || RESERVED.has(code) || taken.has(code)) {
        continue;
      }
      taken.add(code);
      keys.push(key);
      freeForm.push({ code, name: key, worksheetRow: false });
    }
  }

  const codes = levelAttributes.map(() => new ValueCodes());
  const freeFormValues = keys.map(() => new Set<string>());
  const rows = leaves.map((leaf) => {
    const ancestors = new Map<number, string>();
    for (
      let member: TreeMember | undefined = leaf;
      member !== undefined;
      member = member.parentCode === '' ? undefined : byCode.get(member.parentCode)
    ) {
      ancestors.set(member.depth, member.name);
    }
    return [
      leaf.code,
      leaf.name,
      ...levelAttributes.map((_, at) => {
        const name = ancestors.get(at);
        return name === undefined ? '' : (codes[at] as ValueCodes).of(name);
      }),
      ...keys.map((key, at) => {
        const value = leaf.attributes?.[key];
        const code = value === undefined ? '' : String(value).trim();
        if (code !== '') {
          (freeFormValues[at] as Set<string>).add(code);
        }
        return code;
      }),
    ];
  });

  const attributes = [...levelAttributes, ...freeForm];
  return {
    mainItem: levels[deepest] ?? dimension.name,
    attributes,
    values: [
      ...levelAttributes.flatMap((attribute, at) =>
        [...(codes[at] as ValueCodes).names].map(([name, code]) => ({
          attribute: attribute.code,
          code,
          description: name,
        })),
      ),
      ...freeForm.flatMap((attribute, at) =>
        [...(freeFormValues[at] as Set<string>)].map((code) => ({
          attribute: attribute.code,
          code,
          description: code,
        })),
      ),
    ],
    header: ['code', 'name', ...attributes.map((attribute) => attribute.code)],
    rows,
  };
}

/** A dimension and the main items file cut from it. */
export interface DimensionItems {
  readonly dimension: TreeDimension;
  readonly items: ItemsFile;
}

export function buildAllItems(dimensions: readonly TreeDimension[]): DimensionItems[] {
  return dimensions.map((dimension) => ({ dimension, items: buildItems(dimension) }));
}

/** Writes `attributes.csv`, `attribute_values.csv` and one main items file per dimension. */
export async function writeItemFiles(
  sink: FixtureSink,
  built: readonly DimensionItems[],
): Promise<ManifestFile[]> {
  const written: ManifestFile[] = [];
  const attributes = new FileWriter(sink, FILES.attributes);
  await attributes.line(csvRow(HEADERS.attributes), true);
  for (const { dimension, items } of built) {
    for (const attribute of items.attributes) {
      await attributes.line(
        csvRow([
          dimension.code,
          attribute.code,
          attribute.name,
          attribute.worksheetRow ? 'true' : 'false',
        ]),
      );
    }
  }
  written.push(await attributes.close());
  const values = new FileWriter(sink, FILES.attributeValues);
  await values.line(csvRow(HEADERS.attributeValues), true);
  for (const { dimension, items } of built) {
    for (const value of items.values) {
      await values.line(csvRow([dimension.code, value.attribute, value.code, value.description]));
    }
  }
  written.push(await values.close());
  for (const { dimension, items } of built) {
    const writer = new FileWriter(sink, FILES.items(dimension.code));
    await writer.line(csvRow(items.header), true);
    for (const row of items.rows) {
      await writer.line(csvRow(row));
    }
    written.push(await writer.close());
  }
  return written;
}
