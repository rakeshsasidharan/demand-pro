import { describe, expect, it } from 'vitest';
import { DatagenConfigSchema, type DatagenConfigInput } from './config';
import { resolveConfig } from './generate';
import { presetConfig } from './presets';

function withChange(change: (config: DatagenConfigInput) => void): DatagenConfigInput {
  const config = structuredClone(presetConfig('small'));
  change(config);
  return config;
}

function messages(config: DatagenConfigInput): string[] {
  const result = DatagenConfigSchema.safeParse(config);
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('presets', () => {
  it.each(['small', 'medium', 'large'] as const)('%s is a valid configuration', (name) => {
    expect(DatagenConfigSchema.safeParse(presetConfig(name)).success).toBe(true);
  });

  it('use Product (4 levels) × Location (3 levels), 5 measures in 2 cubes and two years', () => {
    const config = resolveConfig(presetConfig('small'));
    expect(config.dimensions.map((d) => [d.code, d.levels.length])).toEqual([
      ['PRODUCT', 4],
      ['LOCATION', 3],
    ]);
    expect(config.cubes.map((c) => c.measures.length)).toEqual([4, 1]);
    expect(config.time.horizonEndYear - config.time.horizonStartYear + 1).toBe(2);
  });

  it('target 1k, 10k and 50k intersections', () => {
    expect(
      (['small', 'medium', 'large'] as const).map(
        (name) => presetConfig(name).cubes[0]?.intersections,
      ),
    ).toEqual([1000, 10000, 50000]);
  });

  it('takes the seed as an argument', () => {
    expect(presetConfig('small', 7).seed).toBe(7);
  });
});

describe('DatagenConfigSchema', () => {
  it('applies defaults', () => {
    const config = resolveConfig(presetConfig('small'));
    expect(config.cubes[0]?.measures[0]?.profile).toMatchObject({
      kind: 'demand',
      seasonality: 0.3,
      zeroRate: 0.02,
    });
    expect(config.cubes[0]?.measures[0]?.spreadFallback).toBe('equal');
  });

  it('rejects a negative or fractional seed', () => {
    expect(messages(withChange((c) => (c.seed = -1))).length).toBeGreaterThan(0);
    expect(messages(withChange((c) => (c.seed = 1.5))).length).toBeGreaterThan(0);
  });

  it('allows at most 10 levels per dimension', () => {
    const levels = Array.from({ length: 11 }, (_, i) => ({
      name: `L${i}`,
      prefix: `P${i}`,
      fanOut: 1,
    }));
    expect(messages(withChange((c) => (c.dimensions[0]!.levels = levels))).length).toBeGreaterThan(
      0,
    );
    expect(messages(withChange((c) => (c.dimensions[0]!.levels = levels.slice(0, 10))))).toEqual(
      [],
    );
  });

  it('rejects duplicate codes, prefixes and an unknown cube dimension', () => {
    expect(messages(withChange((c) => (c.dimensions[1]!.code = 'PRODUCT')))).toContain(
      'duplicate dimension code "PRODUCT"',
    );
    expect(messages(withChange((c) => (c.dimensions[0]!.levels[1]!.prefix = 'CAT')))).toContain(
      'prefix "CAT" is used by more than one level',
    );
    expect(messages(withChange((c) => (c.cubes[0]!.dimensions = ['PRODUCT', 'NOPE'])))).toContain(
      'unknown dimension "NOPE"',
    );
    expect(messages(withChange((c) => (c.cubes[1]!.code = 'DEMAND')))).toContain(
      'duplicate cube code "DEMAND"',
    );
  });

  it('reserves TIME for the time dimension', () => {
    expect(messages(withChange((c) => (c.dimensions[0]!.code = 'TIME'))).join()).toContain(
      'reserved',
    );
  });

  it('needs exactly one default scenario', () => {
    expect(messages(withChange((c) => (c.scenarios[1]!.isDefault = true)))).toContain(
      'exactly one scenario must be the default',
    );
    expect(
      messages(
        withChange((c) => {
          c.scenarios = c.scenarios.map((s) => ({ ...s, isDefault: false }));
        }),
      ),
    ).toContain('exactly one scenario must be the default');
  });

  it('requires derived and actuals measures to follow their source', () => {
    const issues = messages(
      withChange((c) => {
        const measures = c.cubes[0]!.measures;
        c.cubes[0]!.measures = [measures[1]!, measures[0]!, measures[2]!, measures[3]!];
      }),
    );
    expect(issues.some((message) => message.includes('must be a measure listed earlier'))).toBe(
      true,
    );
  });

  it('keeps line breaks out of text that becomes CSV', () => {
    expect(messages(withChange((c) => (c.dimensions[0]!.name = 'Pro\nduct'))).join()).toContain(
      'line breaks',
    );
  });

  it('rejects unknown keys', () => {
    expect(
      DatagenConfigSchema.safeParse({ ...presetConfig('small'), surprise: true }).success,
    ).toBe(false);
  });

  it('reports every problem with its path in resolveConfig', () => {
    expect(() => resolveConfig(withChange((c) => (c.seed = -1)))).toThrow(/seed/);
  });
});
