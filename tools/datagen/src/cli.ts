#!/usr/bin/env -S node --import tsx
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { DatagenConfigInput } from './config';
import { fixtureDigest, generateFixture, resolveConfig } from './generate';
import { buildCatalog, type Ec2InstanceType, type HardwareCatalog } from './hardware_catalog';
import { buildHardwareFixture, HARDWARE_SEED } from './hardware_fixture';
import { DEFAULT_SEED, PRESET_ALIASES, presetConfig } from './presets';
import { DirectorySink } from './sink';
import { DirectoryReader, validateFixture } from './validate';

const USAGE = `Usage:
  datagen generate --out <dir> [--preset small|medium|large|1k|10k|50k] [--seed <n>]
                   [--config <file.json>] [--intersections <n>] [--no-values]
  datagen validate <dir>
  datagen hardware catalog --spec <results.csv> --aws <instance-types.json> --out <catalog.json>
  datagen hardware fixture --catalog <catalog.json> --out <dir> [--seed <n>]

generate   Writes a deterministic fixture (CSV files and manifest.json) into <dir>.
           The default preset is small (1k intersections). --config merges a JSON file over
           the preset; --intersections overrides the first cube's intersection count.
validate   Checks a fixture directory against the importer's validation rules.
hardware   The cloud hardware demo dataset. "catalog" picks 200 server types from a SPEC
           CPU2017 result dump and "aws ec2 describe-instance-types" output (bare metal).
           "fixture" turns a catalog into a fixture with components and demand.`;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

async function generate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      out: { type: 'string' },
      preset: { type: 'string', default: 'small' },
      seed: { type: 'string' },
      config: { type: 'string' },
      intersections: { type: 'string' },
      'no-values': { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.out === undefined) {
    fail(`--out is required\n\n${USAGE}`);
  }
  const preset = PRESET_ALIASES[values.preset];
  if (preset === undefined) {
    fail(`unknown preset "${values.preset}" (use ${Object.keys(PRESET_ALIASES).join(', ')})`);
  }
  const seed = values.seed === undefined ? DEFAULT_SEED : Number(values.seed);
  if (!Number.isInteger(seed) || seed < 0) {
    fail('--seed must be a non-negative whole number');
  }

  let config: DatagenConfigInput = presetConfig(preset, seed);
  if (values.config !== undefined) {
    const overrides = JSON.parse(
      await readFile(resolve(values.config), 'utf8'),
    ) as Partial<DatagenConfigInput>;
    config = { ...config, ...overrides };
  }
  if (values.intersections !== undefined) {
    const count = Number(values.intersections);
    const [first, ...rest] = config.cubes;
    if (!Number.isInteger(count) || count < 1 || first === undefined) {
      fail('--intersections must be a positive whole number');
    }
    config = { ...config, cubes: [{ ...first, intersections: count }, ...rest] };
  }
  if (values['no-values']) {
    config = { ...config, includeValues: false };
  }

  resolveConfig(config); // fail early with readable errors
  const started = performance.now();
  const manifest = await generateFixture(config, new DirectorySink(resolve(values.out)));
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const megabytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0) / 1024 / 1024;
  process.stdout.write(
    `Wrote ${manifest.files.length} files (${megabytes.toFixed(1)} MB) to ${values.out} in ${seconds} s\n` +
      `  intersections: ${JSON.stringify(manifest.counts.intersections)}, value rows: ${manifest.counts.valueRows}\n` +
      `  digest: ${fixtureDigest(manifest)}\n`,
  );
}

async function validate(args: string[]): Promise<void> {
  const directory = args[0];
  if (directory === undefined) {
    fail(`a directory is required\n\n${USAGE}`);
  }
  const result = await validateFixture(new DirectoryReader(resolve(directory)));
  for (const issue of result.issues) {
    process.stderr.write(
      `${issue.file}${issue.line > 0 ? `:${issue.line}` : ''}: ${issue.message}\n`,
    );
  }
  if (result.truncated) {
    process.stderr.write('... more issues not shown\n');
  }
  process.stdout.write(
    `${result.ok ? 'Valid' : 'Invalid'}: ${result.stats.members} main items, ${result.stats.intersections} intersections, ${result.stats.valueRows} value rows\n`,
  );
  process.exit(result.ok ? 0 : 1);
}

async function hardwareCatalog(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      spec: { type: 'string' },
      aws: { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  });
  if (values.spec === undefined || values.aws === undefined || values.out === undefined) {
    fail(`--spec, --aws and --out are required\n\n${USAGE}`);
  }
  // The SPEC dump is Latin-1; the AWS CLI writes UTF-8 JSON.
  const spec = await readFile(resolve(values.spec), 'latin1');
  const aws = JSON.parse(await readFile(resolve(values.aws), 'utf8')) as {
    InstanceTypes?: Ec2InstanceType[];
  };
  if (!Array.isArray(aws.InstanceTypes)) {
    fail('--aws must be the JSON output of "aws ec2 describe-instance-types"');
  }
  const catalog = buildCatalog(spec, aws.InstanceTypes);
  await writeFile(resolve(values.out), `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  const bySource = (source: string) => catalog.servers.filter((s) => s.source === source).length;
  process.stdout.write(
    `Wrote ${catalog.servers.length} server types (${bySource('spec')} from SPEC, ${bySource('aws')} from AWS) to ${values.out}\n` +
      `  SPEC: ${catalog.sources.spec.rows} results, ${catalog.sources.spec.usable} distinct systems\n` +
      `  AWS: ${catalog.sources.aws.instanceTypes} instance types, ${catalog.sources.aws.usable} usable bare-metal types\n`,
  );
}

async function hardwareFixture(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      catalog: { type: 'string' },
      out: { type: 'string' },
      seed: { type: 'string' },
    },
    strict: true,
  });
  if (values.catalog === undefined || values.out === undefined) {
    fail(`--catalog and --out are required\n\n${USAGE}`);
  }
  const seed = values.seed === undefined ? HARDWARE_SEED : Number(values.seed);
  if (!Number.isInteger(seed) || seed < 0) {
    fail('--seed must be a non-negative whole number');
  }
  const catalog = JSON.parse(await readFile(resolve(values.catalog), 'utf8')) as HardwareCatalog;
  const manifest = await buildHardwareFixture(
    catalog,
    new DirectorySink(resolve(values.out)),
    seed,
  );
  const megabytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0) / 1024 / 1024;
  process.stdout.write(
    `Wrote ${manifest.files.length} files (${megabytes.toFixed(1)} MB) to ${values.out}\n` +
      `  members: ${JSON.stringify(manifest.counts.members)}\n` +
      `  intersections: ${JSON.stringify(manifest.counts.intersections)}, value rows: ${manifest.counts.valueRows}\n`,
  );
}

async function hardware(args: string[]): Promise<void> {
  const [step, ...rest] = args;
  if (step === 'catalog') {
    await hardwareCatalog(rest);
  } else if (step === 'fixture') {
    await hardwareFixture(rest);
  } else {
    fail(USAGE);
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'generate') {
  await generate(rest);
} else if (command === 'validate') {
  await validate(rest);
} else if (command === 'hardware') {
  await hardware(rest);
} else {
  fail(USAGE);
}
