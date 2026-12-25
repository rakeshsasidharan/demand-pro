import { DuckDBInstance } from '@duckdb/node-api';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeSampleExport } from './sample_export';

const GUIDE = readFileSync(
  fileURLToPath(new URL('../../../../design/support-queries.md', import.meta.url)),
  'utf8',
);

/** The `sql` blocks of the guide that are named with a `-- check:` line, by name. */
function guideQueries(): Map<string, string> {
  const queries = new Map<string, string>();
  for (const match of GUIDE.matchAll(/```sql\n([\s\S]*?)```/g)) {
    const sql = match[1] as string;
    const name = /^-- check: (\w+)$/m.exec(sql)?.[1];
    if (name !== undefined) {
      queries.set(name, sql);
    }
  }
  return queries;
}

describe('the support guide', () => {
  let root: string;
  let run: (sql: string) => Promise<Array<Record<string, unknown>>>;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'demandpro-export-'));
    writeSampleExport(root);
    const connection = await (await DuckDBInstance.create(':memory:')).connect();
    run = async (sql) =>
      (
        await connection.runAndReadAll(
          sql.replaceAll(
            '<EXPORT>/AWSDynamoDB/*/data/*.json.gz',
            `${root}/AWSDynamoDB/*/data/*.json.gz`,
          ),
        )
      ).getRowObjectsJson() as Array<Record<string, unknown>>;
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('has an example for each question it promises', () => {
    expect([...guideQueries().keys()].sort()).toEqual([
      'edits_per_user',
      'edits_with_reason',
      'failed_imports',
      'log_tail',
      'model_changes',
      'model_head',
    ]);
  });

  it('counts edits and holds per user and method in the month', async () => {
    const rows = await run(guideQueries().get('edits_per_user') as string);
    expect(rows).toEqual([
      { user_email: 'ada@example.test', method: 'proportional', edits: '1' },
      { user_email: 'ada@example.test', method: 'set', edits: '1' },
      { user_email: 'grace@example.test', method: 'hold', edits: '1' },
      { user_email: 'grace@example.test', method: 'set', edits: '1' },
    ]);
  });

  it('lists edits with a reason per scenario and measure', async () => {
    const rows = await run(guideQueries().get('edits_with_reason') as string);
    expect(rows).toEqual([
      { scenario_id: '1', measure_id: 'm-forecast', reason: 'PROMO', edits: '1' },
      { scenario_id: '2', measure_id: 'm-price', reason: 'PROMO', edits: '1' },
    ]);
  });

  it('reads the log tail and epoch of each scenario, although the items differ in shape', async () => {
    const rows = await run(guideQueries().get('log_tail') as string);
    expect(rows).toEqual([
      { scenario_id: '1', tail_version: '3', epoch: '3' },
      { scenario_id: '2', tail_version: '1', epoch: '3' },
    ]);
  });

  it('finds the failed import and its first problem', async () => {
    const rows = await run(guideQueries().get('failed_imports') as string);
    expect(rows).toEqual([
      {
        job_id: 'job-bad',
        type: 'values',
        created_by: 'grace@example.test',
        first_issue: 'unknown member "XYZ"',
      },
    ]);
  });

  it('lists the model changes and the head', async () => {
    expect(await run(guideQueries().get('model_changes') as string)).toEqual([
      { model_version: '3', user_email: 'grace@example.test', entity: 'measure', action: 'create' },
      { model_version: '2', user_email: 'ada@example.test', entity: 'dimension', action: 'create' },
    ]);
    expect(await run(guideQueries().get('model_head') as string)).toEqual([
      { model_version: '3', changed_by: 'grace@example.test' },
    ]);
  });
});
