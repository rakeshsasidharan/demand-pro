import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseCsvLine } from './csv';
import { FILES, HEADERS } from './formats';
import { fixtureDigest, generateFixture, weekCodes } from './generate';
import { presetConfig } from './presets';
import { MemorySink } from './sink';
import { generateInMemory } from './test_helpers';
import { MemoryReader, validateFixture } from './validate';

const rows = (sink: MemorySink, file: string): string[][] =>
  sink
    .text(file)
    .split('\n')
    .filter(Boolean)
    .map((line) => parseCsvLine(line));

describe('generateFixture: determinism', () => {
  it('writes byte-identical files for the same seed', async () => {
    const a = await generateInMemory();
    const b = await generateInMemory();
    expect([...a.files.keys()]).toEqual([...b.files.keys()]);
    for (const file of a.files.keys()) {
      expect(a.sha256(file), file).toBe(b.sha256(file));
    }
  });

  it('is independent of how the output is chunked', async () => {
    const a = await generateInMemory();
    const tiny = new MemorySink();
    // A sink that re-splits every chunk must receive the same bytes.
    await generateFixture(presetConfig('small'), {
      write: (file, chunk) => tiny.write(file, chunk),
      end: (file) => tiny.end(file),
    });
    for (const file of a.files.keys()) {
      expect(tiny.text(file)).toBe(a.text(file));
    }
  });

  it('writes different values for a different seed', async () => {
    const a = await generateInMemory();
    const b = await generateInMemory(presetConfig('small', 99));
    expect(b.sha256(FILES.values('DEMAND'))).not.toBe(a.sha256(FILES.values('DEMAND')));
    expect(b.sha256(FILES.intersections('DEMAND'))).not.toBe(
      a.sha256(FILES.intersections('DEMAND')),
    );
  });

  it('does not change the intersections or members when only the value profile changes', async () => {
    const a = await generateInMemory();
    const config = presetConfig('small');
    const first = config.cubes[0]!.measures[0]!;
    if (first.profile.kind !== 'demand') throw new Error('test setup');
    first.profile = { ...first.profile, noise: 0.5 };
    const b = await generateInMemory(config);
    expect(b.sha256(FILES.items('PRODUCT'))).toBe(a.sha256(FILES.items('PRODUCT')));
    expect(b.sha256(FILES.items('LOCATION'))).toBe(a.sha256(FILES.items('LOCATION')));
    expect(b.sha256(FILES.intersections('DEMAND'))).toBe(a.sha256(FILES.intersections('DEMAND')));
    expect(b.sha256(FILES.values('DEMAND'))).not.toBe(a.sha256(FILES.values('DEMAND')));
    // Pricing has its own streams, so it is untouched too.
    expect(b.sha256(FILES.values('PRICING'))).toBe(a.sha256(FILES.values('PRICING')));
  });

  it('writes no clock, host or path information', async () => {
    const sink = await generateInMemory();
    const text = [...sink.files.keys()].map((file) => sink.text(file)).join('\n');
    expect(text).not.toMatch(/\/home\/|\/tmp\/|\d{4}-\d{2}-\d{2}T\d{2}:/);
  });
});

describe('generateFixture: shape', () => {
  it('writes the documented files with the documented headers', async () => {
    const sink = await generateInMemory();
    expect([...sink.files.keys()].sort()).toEqual(
      [
        FILES.dimensions,
        FILES.attributes,
        FILES.attributeValues,
        FILES.items('PRODUCT'),
        FILES.items('LOCATION'),
        FILES.time,
        FILES.scenarios,
        FILES.cubes,
        FILES.measures,
        FILES.intersections('DEMAND'),
        FILES.intersections('PRICING'),
        FILES.values('DEMAND'),
        FILES.values('PRICING'),
        FILES.manifest,
      ].sort(),
    );
    expect(rows(sink, FILES.dimensions)[0]).toEqual([...HEADERS.dimensions]);
    expect(rows(sink, FILES.attributes)[0]).toEqual([...HEADERS.attributes]);
    expect(rows(sink, FILES.measures)[0]).toEqual([...HEADERS.measures]);
    expect(rows(sink, FILES.intersections('DEMAND'))[0]).toEqual(['PRODUCT', 'LOCATION']);
    expect(rows(sink, FILES.intersections('PRICING'))[0]).toEqual(['PRODUCT']);
  });

  it('uses LF line endings, one final newline and no blank lines', async () => {
    const sink = await generateInMemory();
    for (const file of sink.files.keys()) {
      const text = sink.text(file);
      expect(text, file).not.toContain('\r');
      expect(text.endsWith('\n'), file).toBe(true);
      expect(text.endsWith('\n\n'), file).toBe(false);
    }
  });

  it('has Product with a main item and 6 attributes and Location with a main item and 5', async () => {
    const sink = await generateInMemory();
    const dimensions = rows(sink, FILES.dimensions).slice(1);
    expect(dimensions).toEqual([
      ['PRODUCT', 'Product', 'Product'],
      ['LOCATION', 'Location', 'Site'],
    ]);
    const attributes = rows(sink, FILES.attributes).slice(1);
    expect(
      attributes.filter((row) => row[0] === 'PRODUCT').map((row) => [row[1], row[2], row[3]]),
    ).toEqual([
      ['CATEGORY', 'Category', 'true'],
      ['FAMILY', 'Family', 'true'],
      ['TYPE', 'Type', 'true'],
      ['SEGMENT', 'segment', 'false'],
      ['RANK', 'rank', 'false'],
      ['ACTIVE', 'active', 'false'],
    ]);
    expect(
      attributes.filter((row) => row[0] === 'LOCATION').map((row) => [row[1], row[3]]),
    ).toEqual([
      ['REGION', 'true'],
      ['COUNTRY', 'true'],
      ['SEGMENT', 'false'],
      ['RANK', 'false'],
      ['ACTIVE', 'false'],
    ]);
  });

  it('writes the value lists of every attribute: level names for levels, the text for free-form values', async () => {
    const sink = await generateInMemory();
    const values = rows(sink, FILES.attributeValues);
    expect(values[0]).toEqual([...HEADERS.attributeValues]);
    expect(values.slice(1, 4)).toEqual([
      ['PRODUCT', 'CATEGORY', 'CATEGORY-01', 'Category 01'],
      ['PRODUCT', 'CATEGORY', 'CATEGORY-02', 'Category 02'],
      ['PRODUCT', 'CATEGORY', 'CATEGORY-03', 'Category 03'],
    ]);
    // The main items file adds no values (#264): every attribute has a list, and a free-form
    // value is its own code and description.
    expect(new Set(values.slice(1).map((row) => `${row[0]}.${row[1]}`))).toEqual(
      new Set([
        'PRODUCT.CATEGORY',
        'PRODUCT.FAMILY',
        'PRODUCT.TYPE',
        'PRODUCT.SEGMENT',
        'PRODUCT.RANK',
        'PRODUCT.ACTIVE',
        'LOCATION.REGION',
        'LOCATION.COUNTRY',
        'LOCATION.SEGMENT',
        'LOCATION.RANK',
        'LOCATION.ACTIVE',
      ]),
    );
    const active = values.filter((row) => row[0] === 'PRODUCT' && row[1] === 'ACTIVE');
    expect(active.every((row) => row[2] === row[3])).toBe(true);
  });

  it('writes a main items file per dimension: one row per leaf, the values of its ancestors', async () => {
    const sink = await generateInMemory();
    const products = rows(sink, FILES.items('PRODUCT'));
    expect(products[0]).toEqual([
      'code',
      'name',
      'CATEGORY',
      'FAMILY',
      'TYPE',
      'SEGMENT',
      'RANK',
      'ACTIVE',
    ]);
    expect(products[1]?.slice(0, 5)).toEqual([
      'SKU-001',
      'Product 001',
      'CATEGORY-01',
      'FAMILY-01',
      'TYPE-01',
    ]);
    expect(products[1]?.[5]).toMatch(/^S[1-4]$/);
    const locations = rows(sink, FILES.items('LOCATION'));
    expect(locations[1]?.slice(0, 4)).toEqual(['SIT-01', 'Site 01', 'REGION-01', 'COUNTRY-01']);
  });

  it('writes main item counts that match the leaf level of the manifest', async () => {
    const sink = new MemorySink();
    const manifest = await generateFixture(presetConfig('small'), sink);
    for (const [dimension, counts] of Object.entries(manifest.counts.members)) {
      expect(rows(sink, FILES.items(dimension)).length - 1).toBe(counts.at(-1));
    }
    // The top levels stay within the 20% variance of their configured fan-out (4 and 3).
    expect(manifest.counts.members['PRODUCT']?.[0]).toBeGreaterThanOrEqual(3);
    expect(manifest.counts.members['PRODUCT']?.[0]).toBeLessThanOrEqual(5);
    expect(manifest.counts.members['LOCATION']?.[0]).toBeGreaterThanOrEqual(2);
    expect(manifest.counts.members['LOCATION']?.[0]).toBeLessThanOrEqual(4);
  });

  it.each([
    ['small', 1000],
    ['medium', 10000],
    ['large', 50000],
  ] as const)('writes exactly %s intersections (%i) without values', async (preset, expected) => {
    const config = { ...presetConfig(preset), includeValues: false };
    const sink = new MemorySink();
    const manifest = await generateFixture(config, sink);
    expect(manifest.counts.intersections['DEMAND']).toBe(expected);
    expect(rows(sink, FILES.intersections('DEMAND'))).toHaveLength(expected + 1);
    expect(sink.files.has(FILES.values('DEMAND'))).toBe(false);
    const validation = await validateFixture(new MemoryReader(sink));
    expect(validation.issues).toEqual([]);
  });

  it('writes distinct intersections of main items only', async () => {
    const sink = await generateInMemory();
    const codes = (dimension: string): Set<string> =>
      new Set(
        rows(sink, FILES.items(dimension))
          .slice(1)
          .map((row) => row[0]!),
      );
    const products = codes('PRODUCT');
    const locations = codes('LOCATION');
    const demand = rows(sink, FILES.intersections('DEMAND')).slice(1);
    expect(new Set(demand.map((row) => row.join('|'))).size).toBe(demand.length);
    for (const [product, location] of demand) {
      expect(products.has(product!)).toBe(true);
      expect(locations.has(location!)).toBe(true);
    }
  });

  it('gives the Pricing cube every product', async () => {
    const sink = await generateInMemory();
    const products = rows(sink, FILES.items('PRODUCT')).slice(1);
    expect(rows(sink, FILES.intersections('PRICING')).length - 1).toBe(products.length);
  });

  it('defines 5 measures in 2 cubes with the documented rules', async () => {
    const sink = await generateInMemory();
    const measures = rows(sink, FILES.measures).slice(1);
    expect(measures.map((row) => [row[0], row[1]])).toEqual([
      ['DEMAND', 'UNCONSTRAINED'],
      ['DEMAND', 'P50'],
      ['DEMAND', 'CONSENSUS'],
      ['DEMAND', 'ACTUAL_ORDERS'],
      ['PRICING', 'AVG_SELLING_PRICE'],
    ]);
    expect(measures.map((row) => row[3])).toEqual(['1', '2', '3', '4', '1']);
    expect(measures.find((row) => row[1] === 'CONSENSUS')?.[5]).toBe('true');
    expect(measures.find((row) => row[1] === 'P50')?.[5]).toBe('false');
    expect(JSON.parse(measures[4]![4]!)).toEqual({
      default: 'average',
      overrides: [{ dimensionId: 'TIME', rule: 'last' }],
    });
  });

  it('covers two years of weeks as columns of the value files', async () => {
    const sink = await generateInMemory();
    const weeks = weekCodes(presetConfig('small'));
    expect(weeks).toHaveLength(105);
    expect(weeks[0]).toBe('Y2025-W01');
    const header = rows(sink, FILES.values('DEMAND'))[0]!;
    expect(header.slice(0, 4)).toEqual(['scenario_code', 'measure_code', 'PRODUCT', 'LOCATION']);
    expect(header.slice(4)).toEqual(weeks);
  });

  it('writes one value row per measure and intersection, for the default scenario', async () => {
    const sink = await generateInMemory();
    const values = rows(sink, FILES.values('DEMAND')).slice(1);
    expect(values).toHaveLength(1000 * 4);
    expect(new Set(values.map((row) => row[0]))).toEqual(new Set(['BASELINE']));
    expect(values.slice(0, 4).map((row) => row[1])).toEqual([
      'UNCONSTRAINED',
      'P50',
      'CONSENSUS',
      'ACTUAL_ORDERS',
    ]);
    expect(values.every((row) => row.length === 4 + 105)).toBe(true);
  });

  it('writes numbers with the measure decimals and empty cells for null', async () => {
    const sink = await generateInMemory();
    const demand = rows(sink, FILES.values('DEMAND')).slice(1);
    const cells = (measure: string) =>
      demand.filter((row) => row[1] === measure).flatMap((row) => row.slice(4));
    expect(cells('UNCONSTRAINED').every((cell) => /^\d+$/.test(cell))).toBe(true);
    const price = rows(sink, FILES.values('PRICING'))
      .slice(1)
      .flatMap((row) => row.slice(3));
    expect(price.every((cell) => /^\d+\.\d{2}$/.test(cell))).toBe(true);
  });

  it('keeps null (empty) apart from zero: open periods of actuals are empty, zeros exist', async () => {
    const sink = await generateInMemory();
    const weeks = weekCodes(presetConfig('small'));
    const demand = rows(sink, FILES.values('DEMAND')).slice(1);
    const actuals = demand.filter((row) => row[1] === 'ACTUAL_ORDERS');
    const lastClosed = weeks.indexOf('Y2025-W52');
    for (const row of actuals) {
      const cells = row.slice(4);
      expect(cells.slice(0, lastClosed + 1).every((cell) => cell !== '')).toBe(true);
      expect(cells.slice(lastClosed + 1).every((cell) => cell === '')).toBe(true);
    }
    const unconstrained = demand
      .filter((row) => row[1] === 'UNCONSTRAINED')
      .flatMap((row) => row.slice(4));
    expect(unconstrained.every((cell) => cell !== '')).toBe(true);
    expect(unconstrained.filter((cell) => cell === '0').length).toBeGreaterThan(0);
  });

  it('derives P50 and Consensus from Unconstrained', async () => {
    const sink = await generateInMemory();
    const demand = rows(sink, FILES.values('DEMAND')).slice(1);
    let unconstrained = 0;
    let p50 = 0;
    let consensus = 0;
    for (const row of demand) {
      const total = row.slice(4).reduce((sum, cell) => sum + Number(cell || 0), 0);
      if (row[1] === 'UNCONSTRAINED') unconstrained += total;
      if (row[1] === 'P50') p50 += total;
      if (row[1] === 'CONSENSUS') consensus += total;
    }
    expect(p50 / unconstrained).toBeGreaterThan(0.85);
    expect(p50 / unconstrained).toBeLessThan(1.02);
    expect(consensus / p50).toBeGreaterThan(0.93);
    expect(consensus / p50).toBeLessThan(1.07);
  });

  it('shows seasonality: the weekly profile is not flat', async () => {
    const sink = await generateInMemory();
    const demand = rows(sink, FILES.values('DEMAND'))
      .slice(1)
      .filter((row) => row[1] === 'UNCONSTRAINED');
    const totals = Array.from({ length: 52 }, (_, week) =>
      demand.reduce((sum, row) => sum + Number(row[4 + week]), 0),
    );
    expect(Math.max(...totals) / Math.min(...totals)).toBeGreaterThan(1.1);
  });
});

describe('generateFixture: manifest', () => {
  it('records the row count, size and SHA-256 of every file', async () => {
    const sink = new MemorySink();
    const manifest = await generateFixture(presetConfig('small'), sink);
    expect(manifest.files.map((file) => file.name)).not.toContain(FILES.manifest);
    for (const file of manifest.files) {
      const text = sink.text(file.name);
      expect(file.sha256, file.name).toBe(createHash('sha256').update(text).digest('hex'));
      expect(file.bytes, file.name).toBe(Buffer.byteLength(text));
      expect(file.rows, file.name).toBe(text.split('\n').filter(Boolean).length - 1);
    }
    expect(JSON.parse(sink.text(FILES.manifest))).toEqual(JSON.parse(JSON.stringify(manifest)));
  });

  it('records the resolved configuration, so the fixture can be regenerated', async () => {
    const sink = new MemorySink();
    const manifest = await generateFixture(presetConfig('small', 5), sink);
    expect(manifest.config.seed).toBe(5);
    const again = new MemorySink();
    await generateFixture(manifest.config, again);
    expect(again.text(FILES.items('PRODUCT'))).toBe(sink.text(FILES.items('PRODUCT')));
    expect(fixtureDigest(manifest)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('generateFixture: errors', () => {
  it('rejects more intersections than the dimensions can combine', async () => {
    const config = presetConfig('small');
    config.cubes[0]!.intersections = 10_000_000;
    await expect(generateFixture(config, new MemorySink())).rejects.toThrow(/only have/);
  });

  it('rejects an invalid configuration with readable paths', async () => {
    const config = presetConfig('small');
    config.cubes[0]!.dimensions = ['PRODUCT', 'NOPE'];
    await expect(generateFixture(config, new MemorySink())).rejects.toThrow(/cubes\.0\.dimensions/);
  });
});

describe('generateFixture: other configurations', () => {
  it('supports a single-dimension cube with a fiscal calendar and a custom shape', async () => {
    const config = presetConfig('small');
    config.dimensions = [
      {
        code: 'ITEM',
        name: 'Item',
        levels: [
          { name: 'Group', prefix: 'GRP', fanOut: 2 },
          { name: 'Item', prefix: 'ITM', fanOut: 3 },
        ],
      },
    ];
    config.cubes = [
      {
        code: 'SALES',
        name: 'Sales',
        dimensions: ['ITEM'],
        intersections: 'all',
        measures: [config.cubes[1]!.measures[0]!],
      },
    ];
    config.time = {
      type: 'fiscal_445',
      fiscalYearStart: { month: 2, weekday: 1 },
      weekStartDay: 1,
      horizonStartYear: 2024,
      horizonEndYear: 2024,
    };
    const sink = await generateInMemory(config);
    expect(rows(sink, FILES.intersections('SALES')).length - 1).toBe(6);
    const validation = await validateFixture(new MemoryReader(sink));
    expect(validation.issues).toEqual([]);
    const header = rows(sink, FILES.values('SALES'))[0]!;
    expect(header.length - 3).toBeGreaterThanOrEqual(52);
  });
});
