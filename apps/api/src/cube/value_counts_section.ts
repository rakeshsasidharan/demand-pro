import { gunzipSync, gzipSync } from 'node:zlib';
import { ValueCounts } from '../event_log/value_counts';
import type { LoadedCube } from './loaded_cube';

/**
 * The count section of a scenario base (design §14.3): how many non-null cells each measure
 * holds on each intersection, summed over the weeks. It is counted from the values when the base
 * is written (a compaction, an import or a copy), never summed from earlier counts, so it cannot
 * drift. It is gzip of a JSON object of three lists, which keeps ids once:
 * `{ measures, intersections, entries }`, where `entries` is a flat list of
 * `measureIndex, intersectionIndex, count` triples for the non-zero counts.
 */
interface CountSection {
  readonly measures: readonly string[];
  readonly intersections: readonly string[];
  readonly entries: readonly number[];
}

const GZIP_LEVEL = 1;

export class CountSectionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'CountSectionError';
  }
}

/** Counts the non-null cells of every measure on every intersection of the cubes. */
export function encodeCountSection(
  cubes: readonly (Pick<LoadedCube, 'values'> & {
    readonly structure: Pick<LoadedCube['structure'], 'rowCount' | 'weekCount' | 'rowIds'>;
  })[],
): Buffer {
  const measures: string[] = [];
  const measureIndex = new Map<string, number>();
  const intersections: string[] = [];
  const intersectionIndex = new Map<string, number>();
  const entries: number[] = [];
  const indexOf = (ids: string[], index: Map<string, number>, id: string): number => {
    let at = index.get(id);
    if (at === undefined) {
      at = ids.length;
      ids.push(id);
      index.set(id, at);
    }
    return at;
  };
  for (const loaded of cubes) {
    const { rowCount, weekCount, rowIds } = loaded.structure;
    for (const [measureId, column] of loaded.values) {
      let measureAt: number | undefined;
      for (let row = 0; row < rowCount; row += 1) {
        let count = 0;
        const from = row * weekCount;
        for (let at = from; at < from + weekCount; at += 1) {
          if (!Number.isNaN(column[at])) {
            count += 1;
          }
        }
        if (count > 0) {
          measureAt ??= indexOf(measures, measureIndex, measureId);
          entries.push(
            measureAt,
            indexOf(intersections, intersectionIndex, rowIds[row] as string),
            count,
          );
        }
      }
    }
  }
  const section: CountSection = { measures, intersections, entries };
  return gzipSync(Buffer.from(JSON.stringify(section), 'utf8'), { level: GZIP_LEVEL });
}

function isSection(value: unknown): value is CountSection {
  const section = value as Partial<CountSection> | null;
  return (
    section !== null &&
    typeof section === 'object' &&
    Array.isArray(section.measures) &&
    Array.isArray(section.intersections) &&
    Array.isArray(section.entries) &&
    section.entries.length % 3 === 0
  );
}

export function decodeCountSection(bytes: Uint8Array): ValueCounts {
  let section: unknown;
  try {
    section = JSON.parse(gunzipSync(bytes).toString('utf8'));
  } catch {
    throw new CountSectionError('the count section is not valid');
  }
  if (!isSection(section)) {
    throw new CountSectionError('the count section is not valid');
  }
  const counts = new ValueCounts();
  for (let at = 0; at < section.entries.length; at += 3) {
    const measure = section.measures[section.entries[at] as number];
    const intersection = section.intersections[section.entries[at + 1] as number];
    const count = section.entries[at + 2] as number;
    if (measure === undefined || intersection === undefined || !Number.isInteger(count)) {
      throw new CountSectionError('the count section names a measure or intersection it lacks');
    }
    counts.add(measure, intersection, count);
  }
  return counts;
}
