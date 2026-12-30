import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FILES } from './formats';
import { generateFixture, type FixtureManifest } from './generate';
import { FAMILIES, SERVERS_PER_FAMILY, type HardwareCatalog } from './hardware_catalog';
import { buildHardwareFixture, type HardwareManifest } from './hardware_fixture';
import { DEFAULT_SEED, presetConfig } from './presets';
import { MemorySink } from './sink';
import { DirectoryReader, validateFixture } from './validate';

const SMALL = fileURLToPath(new URL('../fixtures/small/', import.meta.url));

describe('committed small fixture (1k intersections)', () => {
  it('passes the importer validation rules', async () => {
    const result = await validateFixture(new DirectoryReader(SMALL));
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('is exactly what the generator writes today, so it is never stale', async () => {
    const fresh = new MemorySink();
    await generateFixture(presetConfig('small', DEFAULT_SEED), fresh);
    const onDisk = (await readdir(SMALL)).sort();
    expect(onDisk).toEqual([...fresh.files.keys()].sort());
    for (const file of onDisk) {
      expect(
        await readFile(join(SMALL, file), 'utf8'),
        `${file} differs: run "pnpm --filter @demandpro/datagen fixtures:small"`,
      ).toBe(fresh.text(file));
    }
  });

  it('has the documented shape', async () => {
    const manifest = JSON.parse(
      await readFile(join(SMALL, FILES.manifest), 'utf8'),
    ) as FixtureManifest;
    expect(manifest.counts.intersections['DEMAND']).toBe(1000);
    expect(manifest.counts.weeks).toBe(105);
    expect(manifest.config.cubes.map((cube) => cube.measures.length)).toEqual([4, 1]);
    expect(manifest.config.seed).toBe(DEFAULT_SEED);
  });

  it('stays small enough to commit', async () => {
    const manifest = JSON.parse(
      await readFile(join(SMALL, FILES.manifest), 'utf8'),
    ) as FixtureManifest;
    const bytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    expect(bytes).toBeLessThan(3 * 1024 * 1024);
  });
});

const HARDWARE = fileURLToPath(new URL('../fixtures/hardware/', import.meta.url));
const HARDWARE_CATALOG = fileURLToPath(new URL('../data/hardware_catalog.json', import.meta.url));

describe('committed hardware demo fixture (#210)', () => {
  it('passes the importer validation rules', async () => {
    const result = await validateFixture(new DirectoryReader(HARDWARE));
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('is exactly what the builder writes from the committed catalog', async () => {
    const catalog = JSON.parse(await readFile(HARDWARE_CATALOG, 'utf8')) as HardwareCatalog;
    const fresh = new MemorySink();
    await buildHardwareFixture(catalog, fresh);
    const onDisk = (await readdir(HARDWARE)).sort();
    expect(onDisk).toEqual([...fresh.files.keys()].sort());
    for (const file of onDisk) {
      expect(
        await readFile(join(HARDWARE, file), 'utf8'),
        `${file} differs: run "pnpm --filter @demandpro/datagen fixtures:hardware"`,
      ).toBe(fresh.text(file));
    }
  });

  it('has 200 server types, 20 in each of 10 families', async () => {
    const catalog = JSON.parse(await readFile(HARDWARE_CATALOG, 'utf8')) as HardwareCatalog;
    expect(catalog.servers).toHaveLength(FAMILIES.length * SERVERS_PER_FAMILY);
    for (const family of FAMILIES) {
      expect(catalog.servers.filter((server) => server.family === family.code)).toHaveLength(
        SERVERS_PER_FAMILY,
      );
    }
  });

  it('stays small enough to commit', async () => {
    const manifest = JSON.parse(
      await readFile(join(HARDWARE, FILES.manifest), 'utf8'),
    ) as HardwareManifest;
    const bytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
    expect(bytes).toBeLessThan(3 * 1024 * 1024);
  });
});
