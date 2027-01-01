import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';

/** One member of a dimension as the tree it was generated from: a level value or a main item. */
export interface FixtureMember {
  readonly dimension: string;
  readonly code: string;
  readonly name: string;
  readonly parentCode: string | undefined;
  readonly depth: number;
  readonly sortOrder: number;
}

/** The members of the seeded fixture, so a spec knows what the grid must show. */
export interface SeededFixture {
  readonly size: '1k' | '10k' | '50k';
  /** The members of one dimension at one depth, in display order. */
  level(dimension: string, depth: number): readonly FixtureMember[];
  /** The children of a member, in display order. */
  children(dimension: string, code: string): readonly FixtureMember[];
  /** The ancestors of a member below the root All, top first. */
  ancestors(dimension: string, code: string): readonly FixtureMember[];
  /** How many intersections (member combinations that hold values) a cube has. */
  intersections(cube: string): number;
  /**
   * A cube's intersections: the dimension codes of its columns and, per intersection, the code of
   * its leaf member in each of them.
   */
  intersectionRows(cube: string): { dimensions: string[]; rows: string[][] };
}

/** Splits one CSV line (RFC 4180 quoting, no line breaks inside a field). */
function columns(line: string): string[] {
  const fields: string[] = [];
  let field = '';
  let quoted = false;
  for (let at = 0; at < line.length; at += 1) {
    const char = line.charAt(at);
    if (quoted) {
      if (char === '"' && line.charAt(at + 1) === '"') {
        field += '"';
        at += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      fields.push(field);
      field = '';
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

/** The rows of a datagen CSV file as records keyed by the header. */
function records(directory: string, file: string): Array<Record<string, string>> {
  const [header = '', ...lines] = readFileSync(join(directory, file), 'utf8').split(/\r?\n/);
  const names = columns(header);
  return lines
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const fields = columns(line);
      return Object.fromEntries(names.map((name, at) => [name, fields[at] ?? '']));
    });
}

/**
 * The tree the datagen fixture was cut from, rebuilt from its main items files: every attribute
 * a worksheet groups its rows by (`attributes.csv`) is a level, its values (`attribute_values.csv`)
 * are the members of that level, and the main items are the leaves. Siblings keep the order in
 * which they first appear.
 */
function membersOf(directory: string): FixtureMember[] {
  const attributes = records(directory, 'attributes.csv');
  const values = new Map(
    records(directory, 'attribute_values.csv').map((row) => [
      `${row['dimension_code']}|${row['attribute_code']}|${row['code']}`,
      row['description'] ?? '',
    ]),
  );
  const members: FixtureMember[] = [];
  for (const { code: dimension = '' } of records(directory, 'dimensions.csv')) {
    const levels = attributes
      .filter((row) => row['dimension_code'] === dimension && row['worksheet_row'] === 'true')
      .map((row) => row['code'] ?? '');
    const seen = new Set<string>();
    const siblings = new Map<string, number>();
    const add = (member: Omit<FixtureMember, 'sortOrder'>): void => {
      const key = `${member.parentCode ?? ''}`;
      const order = (siblings.get(key) ?? 0) + 1;
      siblings.set(key, order);
      members.push({ ...member, sortOrder: order });
    };
    for (const item of records(directory, `items_${dimension.toLowerCase()}.csv`)) {
      let parent: string | undefined;
      levels.forEach((attribute, depth) => {
        const code = item[attribute] ?? '';
        if (!seen.has(`${depth}|${code}`)) {
          seen.add(`${depth}|${code}`);
          add({
            dimension,
            code,
            name: values.get(`${dimension}|${attribute}|${code}`) ?? code,
            parentCode: parent,
            depth,
          });
        }
        parent = code;
      });
      add({
        dimension,
        code: item['code'] ?? '',
        name: item['name'] ?? '',
        parentCode: parent,
        depth: levels.length,
      });
    }
  }
  return members;
}

const cache = new Map<string, SeededFixture>();

/** Reads the fixture the API seeded, from the directory the config put in its metadata. */
export function seededFixture(testInfo: TestInfo): SeededFixture {
  const metadata = testInfo.config.metadata as { fixture?: string; seedDirectory?: string };
  const directory = metadata.seedDirectory;
  const size = metadata.fixture;
  if (directory === undefined || (size !== '1k' && size !== '10k' && size !== '50k')) {
    throw new Error('The acceptance config must name the fixture and its directory');
  }
  const known = cache.get(directory);
  if (known !== undefined) return known;

  const members = membersOf(directory);
  const byKey = new Map(members.map((m) => [`${m.dimension}/${m.code}`, m]));
  const childrenOf = new Map<string, FixtureMember[]>();
  for (const member of members) {
    const key = `${member.dimension}/${member.parentCode ?? ''}`;
    childrenOf.set(key, [...(childrenOf.get(key) ?? []), member]);
  }
  for (const siblings of childrenOf.values()) siblings.sort((a, b) => a.sortOrder - b.sortOrder);
  const sorted = (dimension: string, parent: string | undefined) =>
    childrenOf.get(`${dimension}/${parent ?? ''}`) ?? [];
  // Display order is the tree walked depth first, siblings by their sort order.
  const orders = new Map<string, FixtureMember[]>();
  const displayOrder = (dimension: string): FixtureMember[] => {
    const known = orders.get(dimension);
    if (known !== undefined) return known;
    const walk = (parent: string | undefined): FixtureMember[] =>
      sorted(dimension, parent).flatMap((member) => [member, ...walk(member.code)]);
    const order = walk(undefined);
    orders.set(dimension, order);
    return order;
  };
  const fixture: SeededFixture = {
    size,
    intersections: (cube) => {
      const file = join(directory, `intersections_${cube.toLowerCase()}.csv`);
      const rows = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '');
      return Math.max(0, rows.length - 1);
    },
    intersectionRows: (cube) => {
      const file = join(directory, `intersections_${cube.toLowerCase()}.csv`);
      const [header = '', ...rows] = readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '');
      return { dimensions: header.split(','), rows: rows.map((row) => row.split(',')) };
    },
    level: (dimension, depth) => displayOrder(dimension).filter((m) => m.depth === depth),
    children: (dimension, code) => sorted(dimension, code),
    ancestors: (dimension, code) => {
      const path: FixtureMember[] = [];
      let parent = byKey.get(`${dimension}/${code}`)?.parentCode;
      while (parent !== undefined) {
        const member = byKey.get(`${dimension}/${parent}`);
        if (member === undefined) throw new Error(`Unknown parent ${parent} in ${dimension}`);
        path.unshift(member);
        parent = member.parentCode;
      }
      return path;
    },
  };
  cache.set(directory, fixture);
  return fixture;
}
