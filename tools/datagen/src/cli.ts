#!/usr/bin/env -S node --import tsx
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { DatagenConfigInput } from './config';
import { fixtureDigest, generateFixture, resolveConfig } from './generate';
import { DEFAULT_SEED, PRESET_ALIASES, presetConfig } from './presets';
import { DirectorySink } from './sink';
import { DirectoryReader, validateFixture } from './validate';

const USAGE = `Usage:
  datagen generate --out <dir> [--preset small|medium|large|1k|10k|50k] [--seed <n>]
                   [--config <file.json>] [--intersections <n>] [--no-values]
  datagen validate <dir>

generate   Writes a deterministic fixture (CSV files and manifest.json) into <dir>.
           The default preset is small (1k intersections). --config merges a JSON file over
           the preset; --intersections overrides the first cube's intersection count.
validate   Checks a fixture directory against the importer's validation rules.`;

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
    `${result.ok ? 'Valid' : 'Invalid'}: ${result.stats.members} members, ${result.stats.intersections} intersections, ${result.stats.valueRows} value rows\n`,
  );
  process.exit(result.ok ? 0 : 1);
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'generate') {
  await generate(rest);
} else if (command === 'validate') {
  await validate(rest);
} else {
  fail(USAGE);
}
