import { describe, expect, it } from 'vitest';
import { generateFixture } from './generate';
import { presetConfig } from './presets';
import { MemorySink } from './sink';
import { MemoryReader, validateFixture } from './validate';

/**
 * Acceptance budget of #9: the 50k fixture generates in under 60 s. It is a timing assertion,
 * so it only runs when DEMANDPRO_BENCH=1 (`pnpm test:bench`), not on shared per-PR runners.
 */
const bench = process.env['DEMANDPRO_BENCH'] === '1' ? describe : describe.skip;

bench('benchmark: 50k fixture', () => {
  it('generates, with all values, in under 60 s and passes validation', async () => {
    const sink = new MemorySink();
    const started = performance.now();
    const manifest = await generateFixture(presetConfig('large'), sink);
    const seconds = (performance.now() - started) / 1000;
    console.log(`50k fixture: ${seconds.toFixed(1)} s, ${manifest.counts.valueRows} value rows`);
    expect(manifest.counts.intersections['DEMAND']).toBe(50_000);
    expect(seconds).toBeLessThan(60);
    const result = await validateFixture(new MemoryReader(sink), { maxIssues: 5 });
    expect(result.issues).toEqual([]);
  }, 120_000);
});
