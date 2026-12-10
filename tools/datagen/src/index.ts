export const PACKAGE_NAME = '@demandpro/datagen';

export {
  DatagenConfigSchema,
  TIME_DIMENSION_CODE,
  type CubeSpec,
  type DatagenConfig,
  type DatagenConfigInput,
  type DimensionSpec,
  type MeasureSpec,
} from './config';
export { parseCsvLine, csvField, csvRow } from './csv';
export { DIMENSION_CODE_SEPARATOR, FILES, HEADERS, VALUES_KEY_COLUMNS } from './formats';
export {
  fixtureDigest,
  generateFixture,
  resolveConfig,
  weekCodes,
  type FixtureManifest,
  type ManifestFile,
} from './generate';
export { buildDimension, type GeneratedDimension, type GeneratedMember } from './model';
export { Rng, streamFor } from './prng';
export { DEFAULT_SEED, PRESET_ALIASES, presetConfig, type PresetName } from './presets';
export { DirectorySink, MemorySink, type FixtureSink } from './sink';
export {
  DirectoryReader,
  MemoryReader,
  validateFixture,
  type FixtureIssue,
  type FixtureReader,
  type FixtureValidation,
} from './validate';
