import { generateTimeMembers, type TimeMember } from '@demandpro/calendar';
import { createHash } from 'node:crypto';
import {
  DatagenConfigSchema,
  TIME_DIMENSION_CODE,
  type CubeSpec,
  type DatagenConfig,
  type DatagenConfigInput,
} from './config';
import { csvRow } from './csv';
import { DIMENSION_CODE_SEPARATOR, FILES, HEADERS, VALUES_KEY_COLUMNS } from './formats';
import {
  buildDimension,
  decodeCombination,
  sampleCombinations,
  type GeneratedDimension,
} from './model';
import { streamFor } from './prng';
import { FileWriter, type FixtureSink } from './sink';
import { formatSeries, generateSeries, type WeekInfo } from './values';

export interface ManifestFile {
  readonly name: string;
  readonly rows: number;
  readonly bytes: number;
  readonly sha256: string;
}

export interface FixtureManifest {
  readonly generator: '@demandpro/datagen';
  readonly formatVersion: 1;
  /** The fully resolved configuration, so a fixture can be regenerated from its manifest. */
  readonly config: DatagenConfig;
  readonly counts: {
    readonly weeks: number;
    readonly members: Readonly<Record<string, number[]>>;
    readonly intersections: Readonly<Record<string, number>>;
    readonly valueRows: number;
  };
  readonly files: readonly ManifestFile[];
}

/** Resolves a configuration (defaults applied) or throws a readable error. */
export function resolveConfig(input: DatagenConfigInput): DatagenConfig {
  const parsed = DatagenConfigSchema.safeParse(input);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(config)'}: ${issue.message}`)
      .join('\n  ');
    throw new Error(`invalid datagen configuration:\n  ${details}`);
  }
  return parsed.data;
}

function weeksOf(config: DatagenConfig): { members: TimeMember[]; weeks: WeekInfo[] } {
  const members = generateTimeMembers(config.time);
  const weeks = members
    .filter((member) => member.level === 'week')
    .map((member) => ({ code: member.code, closed: member.status === 'closed' }));
  return { members, weeks };
}

export function weekCodes(input: DatagenConfigInput): string[] {
  return weeksOf(resolveConfig(input)).weeks.map((week) => week.code);
}

interface CubeIntersections {
  readonly spec: CubeSpec;
  readonly dimensions: readonly GeneratedDimension[];
  /** Per intersection, the leaf index in each of the cube's dimensions. */
  readonly rows: readonly (readonly number[])[];
}

function buildIntersections(
  config: DatagenConfig,
  spec: CubeSpec,
  all: ReadonlyMap<string, GeneratedDimension>,
): CubeIntersections {
  const dimensions = spec.dimensions.map((code) => {
    const dimension = all.get(code);
    if (dimension === undefined) {
      throw new Error(`cube ${spec.code} uses unknown dimension ${code}`);
    }
    return dimension;
  });
  const sizes = dimensions.map((dimension) => dimension.leaves.length);
  const total = sizes.reduce((product, size) => product * size, 1);
  const count = spec.intersections === 'all' ? total : spec.intersections;
  if (count > total) {
    throw new Error(
      `cube ${spec.code}: ${count} intersections requested but its dimensions only have ${total} combinations`,
    );
  }
  const rng = streamFor(config.seed, 'intersections', spec.code);
  const indexes = sampleCombinations(total, count, rng);
  return { spec, dimensions, rows: indexes.map((index) => decodeCombination(index, sizes)) };
}

const flag = (value: boolean): string => (value ? 'true' : 'false');

async function writeModel(
  sink: FixtureSink,
  config: DatagenConfig,
  dimensions: readonly GeneratedDimension[],
): Promise<ManifestFile[]> {
  const written: ManifestFile[] = [];
  const open = async (
    name: string,
    header: readonly string[],
    rows: AsyncIterable<string> | Iterable<string>,
  ): Promise<void> => {
    const writer = new FileWriter(sink, name);
    await writer.line(csvRow(header), true);
    for await (const row of rows) {
      await writer.line(row);
    }
    written.push(await writer.close());
  };

  await open(
    FILES.dimensions,
    HEADERS.dimensions,
    dimensions.map((d) => csvRow([d.spec.code, d.spec.name])),
  );
  await open(
    FILES.levels,
    HEADERS.levels,
    dimensions.flatMap((d) =>
      d.spec.levels.map((level, depth) => csvRow([d.spec.code, depth, level.name])),
    ),
  );
  await open(
    FILES.members,
    HEADERS.members,
    (function* () {
      for (const dimension of dimensions) {
        for (const member of dimension.members) {
          yield csvRow([
            dimension.spec.code,
            member.code,
            member.name,
            member.parentCode,
            member.depth,
            member.sortOrder,
            member.attributes === undefined ? '' : JSON.stringify(member.attributes),
          ]);
        }
      }
    })(),
  );
  const { time } = config;
  await open(FILES.time, HEADERS.time, [
    csvRow([
      time.type,
      time.weekStartDay,
      time.horizonStartYear,
      time.horizonEndYear,
      time.fiscalYearStart?.month,
      time.fiscalYearStart?.weekday,
      time.closedThrough,
    ]),
  ]);
  await open(
    FILES.scenarios,
    HEADERS.scenarios,
    config.scenarios.map((s) => csvRow([s.code, s.name, flag(s.isDefault)])),
  );
  await open(
    FILES.cubes,
    HEADERS.cubes,
    config.cubes.map((c) => csvRow([c.code, c.name, c.dimensions.join(DIMENSION_CODE_SEPARATOR)])),
  );
  await open(
    FILES.measures,
    HEADERS.measures,
    config.cubes.flatMap((cube) =>
      cube.measures.map((measure, order) =>
        csvRow([
          cube.code,
          measure.code,
          measure.name,
          order + 1,
          JSON.stringify(measure.aggregation),
          flag(measure.editable),
          measure.spreadFallback,
          measure.validation === undefined ? '' : JSON.stringify(measure.validation),
          JSON.stringify(measure.numberFormat),
        ]),
      ),
    ),
  );
  return written;
}

async function writeIntersections(
  sink: FixtureSink,
  cube: CubeIntersections,
): Promise<ManifestFile> {
  const writer = new FileWriter(sink, FILES.intersections(cube.spec.code));
  await writer.line(csvRow(cube.spec.dimensions), true);
  for (const row of cube.rows) {
    await writer.line(
      csvRow(row.map((leaf, position) => cube.dimensions[position]?.leaves[leaf]?.code ?? '')),
    );
  }
  return writer.close();
}

async function writeValues(
  sink: FixtureSink,
  config: DatagenConfig,
  cube: CubeIntersections,
  weeks: readonly WeekInfo[],
): Promise<ManifestFile> {
  const scenario = config.scenarios.find((s) => s.isDefault);
  if (scenario === undefined) {
    throw new Error('no default scenario');
  }
  const writer = new FileWriter(sink, FILES.values(cube.spec.code), 1024 * 1024);
  await writer.line(
    csvRow([...VALUES_KEY_COLUMNS, ...cube.spec.dimensions, ...weeks.map((week) => week.code)]),
    true,
  );
  for (let index = 0; index < cube.rows.length; index += 1) {
    const leafIndexes = cube.rows[index] ?? [];
    const keys = leafIndexes.map((leaf, position) =>
      csvRow([cube.dimensions[position]?.leaves[leaf]?.code]),
    );
    const sources = new Map<string, Float64Array>();
    for (const measure of cube.spec.measures) {
      const series = generateSeries(config.seed, cube.spec.code, measure, index, weeks, sources);
      sources.set(measure.code, series);
      await writer.line(
        `${scenario.code},${measure.code},${keys.join(',')},${formatSeries(series, measure.numberFormat.decimals)}`,
      );
    }
  }
  return writer.close();
}

/**
 * Generates a fixture into `sink`: the model (dimensions, levels, members, time, scenarios,
 * cubes, measures), the intersections of each cube and, unless `includeValues` is false, the
 * base values of the default scenario. The output depends on the configuration alone, so one
 * seed always gives byte-identical files. A `manifest.json` with row counts and SHA-256 hashes
 * is written last.
 */
export async function generateFixture(
  input: DatagenConfigInput,
  sink: FixtureSink,
): Promise<FixtureManifest> {
  const config = resolveConfig(input);
  const dimensions = config.dimensions.map((spec) => buildDimension(spec, config.seed));
  const byCode = new Map(dimensions.map((dimension) => [dimension.spec.code, dimension]));
  const { weeks } = weeksOf(config);

  const files = await writeModel(sink, config, dimensions);
  const cubes = config.cubes.map((spec) => buildIntersections(config, spec, byCode));
  const intersectionCounts: Record<string, number> = {};
  let valueRows = 0;
  for (const cube of cubes) {
    files.push(await writeIntersections(sink, cube));
    intersectionCounts[cube.spec.code] = cube.rows.length;
  }
  if (config.includeValues) {
    for (const cube of cubes) {
      const file = await writeValues(sink, config, cube, weeks);
      files.push(file);
      valueRows += file.rows;
    }
  }

  const manifest: FixtureManifest = {
    generator: '@demandpro/datagen',
    formatVersion: 1,
    config,
    counts: {
      weeks: weeks.length,
      members: Object.fromEntries(
        dimensions.map((dimension) => [dimension.spec.code, [...dimension.counts]]),
      ),
      intersections: intersectionCounts,
      valueRows,
    },
    files,
  };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  await sink.write(FILES.manifest, text);
  await sink.end(FILES.manifest);
  return manifest;
}

/** SHA-256 over every file's hash, in manifest order: one value that identifies a fixture. */
export function fixtureDigest(manifest: FixtureManifest): string {
  const hash = createHash('sha256');
  for (const file of manifest.files) {
    hash.update(`${file.name}:${file.sha256}\n`);
  }
  return hash.digest('hex');
}

export { TIME_DIMENSION_CODE };
