import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestInfo } from '@playwright/test';

/** One member row of a datagen `members.csv`. */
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
  readonly size: '1k' | '50k';
  /** The members of one dimension at one depth, in display order. */
  level(dimension: string, depth: number): readonly FixtureMember[];
  /** The children of a member, in display order. */
  children(dimension: string, code: string): readonly FixtureMember[];
  /** The ancestors of a member below the root All, top first. */
  ancestors(dimension: string, code: string): readonly FixtureMember[];
  /** How many intersections (member combinations that hold values) a cube has. */
  intersections(cube: string): number;
}

/**
 * Splits one CSV line. Only the last column (`attributes`) is ever quoted, and the specs do not
 * need it, so the first six columns are read up to the first quote.
 */
function columns(line: string): string[] {
  const quote = line.indexOf('"');
  return (quote === -1 ? line : line.slice(0, quote)).split(',');
}

const cache = new Map<string, SeededFixture>();

/** Reads the fixture the API seeded, from the directory the config put in its metadata. */
export function seededFixture(testInfo: TestInfo): SeededFixture {
  const metadata = testInfo.config.metadata as { fixture?: string; seedDirectory?: string };
  const directory = metadata.seedDirectory;
  const size = metadata.fixture;
  if (directory === undefined || (size !== '1k' && size !== '50k')) {
    throw new Error('The acceptance config must name the fixture and its directory');
  }
  const known = cache.get(directory);
  if (known !== undefined) return known;

  const lines = readFileSync(join(directory, 'members.csv'), 'utf8').split(/\r?\n/);
  const members = lines
    .slice(1)
    .filter((line) => line.trim() !== '')
    .map((line): FixtureMember => {
      const [dimension = '', code = '', name = '', parent = '', depth = '0', sort = '0'] =
        columns(line);
      return {
        dimension,
        code,
        name,
        parentCode: parent === '' ? undefined : parent,
        depth: Number(depth),
        sortOrder: Number(sort),
      };
    });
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
