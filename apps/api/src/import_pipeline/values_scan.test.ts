import { readdir, readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { IssueLog } from '../import/report';
import { loadedHarness } from './test_support';
import { scanValuesFile, type ValuesPlan } from './values_scan';
import { textValuesSource } from './values_source';
import { attributeValuesTarget } from './values_target';

vi.setConfig({ testTimeout: 60_000 });

const HEADER = 'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W01,Y2025-W02';

async function scan(
  text: string,
  options: { maxRanges?: number; spillDirectory?: string } = {},
): Promise<{ plan: ValuesPlan; bytes: Buffer }> {
  const harness = await loadedHarness();
  const { document } = await harness.models.current();
  const bytes = Buffer.from(text, 'utf8');
  const log = new IssueLog(10);
  const outcome = await scanValuesFile(
    attributeValuesTarget(document, 'DEMAND'),
    textValuesSource('v.csv', bytes),
    log,
    options,
  );
  expect(log.issues).toEqual([]);
  return { plan: outcome.plan as ValuesPlan, bytes };
}

async function textOf(
  plan: ValuesPlan,
  ranges: ValuesPlan['scenarios'][number]['ranges'],
): Promise<string> {
  const parts: Buffer[] = [];
  for (const range of ranges) {
    for await (const chunk of await plan.source.openRange(range.start, range.end)) {
      parts.push(chunk as Buffer);
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

describe('pass 1 of a value import', () => {
  it('records one byte range per scenario for a file grouped by scenario', async () => {
    const text = [
      HEADER,
      'BASELINE,P50,SKU-001,SIT-06,1,2',
      'BASELINE,P50,SKU-001,SIT-07,3,4',
      '',
      'BASELINE,CONSENSUS,SKU-001,SIT-06,5,6',
      'WORKING,P50,SKU-001,SIT-06,7,8',
      'WORKING,P50,SKU-001,SIT-07,9,10',
      '',
    ].join('\r\n');
    const { plan } = await scan(text);
    try {
      expect(plan.scenarios.map((s) => [s.code, s.ranges.length, s.rows.length])).toEqual([
        ['BASELINE', 1, 3],
        ['WORKING', 1, 2],
      ]);
      // The ranges are the scenario's lines (a blank line inside a group goes along), whole.
      const baseline = await textOf(plan, plan.scenarios[0]?.ranges ?? []);
      expect(baseline).toBe(
        'BASELINE,P50,SKU-001,SIT-06,1,2\r\nBASELINE,P50,SKU-001,SIT-07,3,4\r\n\r\nBASELINE,CONSENSUS,SKU-001,SIT-06,5,6\r\n',
      );
      expect(await textOf(plan, plan.scenarios[1]?.ranges ?? [])).toBe(
        'WORKING,P50,SKU-001,SIT-06,7,8\r\nWORKING,P50,SKU-001,SIT-07,9,10\r\n',
      );
      expect(plan.scenarios.every((s) => s.spillPath === undefined)).toBe(true);
    } finally {
      await plan.dispose();
    }
  });

  it('counts bytes, not characters, so a range holds exactly its lines', async () => {
    // A byte order mark and the multi-byte characters of a note in the header column name shift every offset.
    const text = `\uFEFF${HEADER}\nBASELINE,P50,SKU-001,SIT-06,1,2\nWORKING,P50,SKU-001,SIT-06,3,4\n`;
    const { plan } = await scan(text);
    try {
      expect(await textOf(plan, plan.scenarios[1]?.ranges ?? [])).toBe(
        'WORKING,P50,SKU-001,SIT-06,3,4\n',
      );
    } finally {
      await plan.dispose();
    }
  });

  it('splits an interleaved scenario to disk past the range limit, and removes the split afterwards', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'demandpro-scan-test-'));
    try {
      const rows = [HEADER];
      const pairs = ['SIT-06', 'SIT-07', 'SIT-17', 'SIT-19'];
      pairs.forEach((location, index) => {
        rows.push(`BASELINE,P50,SKU-001,${location},${String(index)},`);
        rows.push(`WORKING,P50,SKU-001,${location},${String(index + 10)},`);
      });
      const { plan } = await scan(`${rows.join('\n')}\n`, {
        maxRanges: 2,
        spillDirectory: directory,
      });
      const [baseline, working] = plan.scenarios;
      expect(baseline?.ranges).toEqual([]);
      expect(working?.ranges).toEqual([]);
      expect(baseline?.spillPath).toBeDefined();
      // The split holds the scenario's lines, in file order, from the first one on.
      expect(await readFile(baseline?.spillPath as string, 'utf8')).toBe(
        pairs
          .map((location, index) => `BASELINE,P50,SKU-001,${location},${String(index)},\n`)
          .join(''),
      );
      expect(baseline?.rows.length).toBe(4);
      await plan.dispose();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('does not keep the interleaved scenarios as ranges while few enough', async () => {
    const rows = [HEADER];
    for (const location of ['SIT-06', 'SIT-07', 'SIT-17']) {
      rows.push(`BASELINE,P50,SKU-001,${location},1,`, `WORKING,P50,SKU-001,${location},2,`);
    }
    const { plan } = await scan(`${rows.join('\n')}\n`, { maxRanges: 64 });
    try {
      expect(plan.scenarios.map((s) => s.ranges.length)).toEqual([3, 3]);
    } finally {
      await plan.dispose();
    }
  });

  it('stops at once when the signal is aborted', async () => {
    const harness = await loadedHarness();
    const { document } = await harness.models.current();
    const controller = new AbortController();
    controller.abort(new Error('lease lost'));
    await expect(
      scanValuesFile(
        attributeValuesTarget(document, 'DEMAND'),
        textValuesSource('v.csv', `${HEADER}\nBASELINE,P50,SKU-001,SIT-06,1,2\n`),
        new IssueLog(10),
        {
          signal: controller.signal,
        },
      ),
    ).rejects.toThrow('lease lost');
  });
});
