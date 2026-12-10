import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { loadFixtureModel } from './fixture_model';
import { ImportService, LAMBDA_MAX_BYTES } from './import_service';
import { fileSource, textSource, type CsvSource } from './source';

const FIXTURE = fileURLToPath(
  new URL('../../../../tools/datagen/fixtures/small/', import.meta.url),
);
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const database = await createTestDatabase();

async function fixtureFile(name: string): Promise<CsvSource> {
  return fileSource(`${FIXTURE}${name}`);
}

async function fixtureText(name: string): Promise<string> {
  return readFile(`${FIXTURE}${name}`, 'utf8');
}

async function count(db: TestDatabase, sql: string): Promise<number> {
  const result = await db.pool.query<{ n: string }>(sql);
  return Number(result.rows[0]?.n ?? -1);
}

async function importAll(service: ImportService, user = 'tester'): Promise<void> {
  const members = await service.importMembers(
    { levels: await fixtureFile('levels.csv'), members: await fixtureFile('members.csv') },
    { user },
  );
  expect(members.issues).toEqual([]);
  for (const cube of ['DEMAND', 'PRICING']) {
    const intersections = await service.importIntersections(
      cube,
      await fixtureFile(`intersections_${cube.toLowerCase()}.csv`),
      { user },
    );
    expect(intersections.issues).toEqual([]);
    const values = await service.importValues(
      cube,
      await fixtureFile(`values_${cube.toLowerCase()}.csv`),
      {
        user,
      },
    );
    expect(values.issues).toEqual([]);
  }
}

describe.skipIf(database === undefined)('import service: datagen fixtures end to end', () => {
  let service: ImportService;

  beforeAll(async () => {
    await loadFixtureModel(database!.pool, FIXTURE);
    service = new ImportService(database!.pool);
  });
  afterAll(async () => {
    await database!.drop();
  });

  it('imports levels, members, intersections and values', async () => {
    const modelBefore = await count(database!, 'SELECT version AS n FROM model_version');
    const members = await service.importMembers({
      levels: await fixtureFile('levels.csv'),
      members: await fixtureFile('members.csv'),
    });
    expect(members).toMatchObject({
      ok: true,
      totalIssues: 0,
      stats: {
        levelRows: 7,
        memberRows: 320,
        levelsCreated: 7,
        membersCreated: 320,
        membersUpdated: 0,
      },
    });
    expect(
      await count(
        database!,
        `SELECT count(*) AS n FROM member m JOIN dimension d ON d.id = m.dimension_id WHERE d.kind = 'standard'`,
      ),
    ).toBe(320 + 2); // plus the two system roots

    const demand = await service.importIntersections(
      'DEMAND',
      await fixtureFile('intersections_demand.csv'),
    );
    expect(demand).toMatchObject({ ok: true, stats: { rows: 1000, intersectionsCreated: 1000 } });
    const pricing = await service.importIntersections(
      'PRICING',
      await fixtureFile('intersections_pricing.csv'),
    );
    expect(pricing).toMatchObject({ ok: true, stats: { rows: 229, intersectionsCreated: 229 } });

    const values = await service.importValues('DEMAND', await fixtureFile('values_demand.csv'), {
      user: 'planner@example.com',
    });
    expect(values.ok).toBe(true);
    expect(values.stats['rows']).toBe(4000);
    expect(values.stats['weekColumns']).toBe(105);
    expect(values.stats['cellsCreated']).toBe(values.stats['cellsInFile']);
    expect(values.stats['cellsUpdated']).toBe(0);
    expect(values.scenarioVersions).toEqual({ BASELINE: 1 });
    const prices = await service.importValues('PRICING', await fixtureFile('values_pricing.csv'));
    expect(prices.ok).toBe(true);

    expect(
      await count(
        database!,
        `SELECT count(*) AS n FROM planning_value WHERE updated_by = 'planner@example.com'`,
      ),
    ).toBe(values.stats['cellsCreated']);
    expect(await count(database!, 'SELECT version AS n FROM model_version')).toBeGreaterThan(
      modelBefore,
    );
    expect(
      await count(
        database!,
        `SELECT version AS n FROM scenario_version sv JOIN scenario s ON s.id = sv.scenario_id WHERE s.code = 'BASELINE'`,
      ),
    ).toBe(2); // one bump per values import
    expect(
      await count(
        database!,
        `SELECT count(*) AS n FROM planning_value WHERE version NOT IN (1, 2)`,
      ),
    ).toBe(0);
  });

  it('stores empty cells as no data, not as zero', async () => {
    const empties = await count(
      database!,
      `SELECT (4000 * 105) - count(*) AS n FROM planning_value pv JOIN measure m ON m.id = pv.measure_id WHERE m.cube_id = (SELECT id FROM cube WHERE code = 'DEMAND')`,
    );
    const text = await fixtureText('values_demand.csv');
    const blanks = text
      .split('\n')
      .slice(1)
      .filter((line) => line !== '')
      .reduce(
        (total, line) =>
          total +
          line
            .split(',')
            .slice(4)
            .filter((cell) => cell === '').length,
        0,
      );
    expect(empties).toBe(blanks);
  });

  it('writes one audit row per scenario and measure, with source import', async () => {
    const rows = await database!.pool.query<{
      source: string;
      leaf_count: number;
      user: string | null;
      method: string;
    }>(
      `SELECT source, leaf_count, "user", method FROM edit_operation e JOIN measure m ON m.id = e.measure_id WHERE m.code = 'P50'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({
      source: 'import',
      user: 'planner@example.com',
      method: 'set',
    });
    expect(rows.rows[0]?.leaf_count).toBeGreaterThan(1000);
  });

  it('is idempotent: importing the same files again changes nothing', async () => {
    const versionBefore = await count(database!, 'SELECT sum(version) AS n FROM scenario_version');
    const modelBefore = await count(database!, 'SELECT version AS n FROM model_version');
    const operationsBefore = await count(database!, 'SELECT count(*) AS n FROM edit_operation');
    const members = await service.importMembers({
      levels: await fixtureFile('levels.csv'),
      members: await fixtureFile('members.csv'),
    });
    expect(members).toMatchObject({
      ok: true,
      stats: { membersCreated: 0, membersUpdated: 0, levelsCreated: 0 },
    });
    const intersections = await service.importIntersections(
      'DEMAND',
      await fixtureFile('intersections_demand.csv'),
    );
    expect(intersections.stats).toMatchObject({
      intersectionsCreated: 0,
      intersectionsExisting: 1000,
    });
    const values = await service.importValues('DEMAND', await fixtureFile('values_demand.csv'));
    expect(values).toMatchObject({
      ok: true,
      scenarioVersions: {},
      stats: { cellsCreated: 0, cellsUpdated: 0 },
    });
    expect(await count(database!, 'SELECT sum(version) AS n FROM scenario_version')).toBe(
      versionBefore,
    );
    expect(await count(database!, 'SELECT version AS n FROM model_version')).toBe(modelBefore);
    expect(await count(database!, 'SELECT count(*) AS n FROM edit_operation')).toBe(
      operationsBefore,
    );
  });

  it('imports late-arriving actuals into closed periods and audits them', async () => {
    const closed = await count(
      database!,
      `SELECT count(*) AS n FROM member WHERE code = 'Y2025-W02' AND status = 'closed'`,
    );
    expect(closed).toBe(1);
    const before = await database!.pool.query<{ value: string }>(
      `SELECT pv.value FROM planning_value pv
         JOIN measure m ON m.id = pv.measure_id AND m.code = 'ACTUAL_ORDERS'
         JOIN member w ON w.id = pv.period_id AND w.code = 'Y2025-W02'
         JOIN intersection i ON i.id = pv.intersection_id
         JOIN member p ON p.id = i.member_ids[1] AND p.code = 'SKU-001'
         JOIN member l ON l.id = i.member_ids[2] AND l.code = 'SIT-06'`,
    );
    expect(before.rows).toHaveLength(1);
    const header = 'scenario_code,measure_code,PRODUCT,LOCATION,Y2025-W02,Y2026-W10\n';
    const late = textSource(
      'late_actuals.csv',
      `${header}BASELINE,ACTUAL_ORDERS,SKU-001,SIT-06,987654.5,41\n`,
    );
    const versionBefore = await count(
      database!,
      `SELECT version AS n FROM scenario_version sv JOIN scenario s ON s.id = sv.scenario_id WHERE s.code = 'BASELINE'`,
    );
    const report = await service.importValues('DEMAND', late, { user: 'finance@example.com' });
    expect(report.ok).toBe(true);
    expect(report.stats).toMatchObject({ cellsInFile: 2, closedPeriodCellsWritten: 1 });
    expect(report.scenarioVersions).toEqual({ BASELINE: versionBefore + 1 });

    const stored = await database!.pool.query<{
      value: string;
      version: string;
      updated_by: string;
    }>(
      `SELECT pv.value, pv.version, pv.updated_by FROM planning_value pv
         JOIN measure m ON m.id = pv.measure_id AND m.code = 'ACTUAL_ORDERS'
         JOIN member w ON w.id = pv.period_id AND w.code = 'Y2025-W02'
         JOIN intersection i ON i.id = pv.intersection_id
         JOIN member p ON p.id = i.member_ids[1] AND p.code = 'SKU-001'
         JOIN member l ON l.id = i.member_ids[2] AND l.code = 'SIT-06'`,
    );
    expect(Number(stored.rows[0]?.value)).toBe(987654.5);
    expect(Number(stored.rows[0]?.version)).toBe(versionBefore + 1);
    expect(stored.rows[0]?.updated_by).toBe('finance@example.com');

    const audit = await database!.pool.query<{
      scope: Record<string, unknown>;
      old_aggregate: string | null;
      new_aggregate: string | null;
      leaf_count: number;
      user: string;
    }>(
      `SELECT scope, old_aggregate, new_aggregate, leaf_count, "user" FROM edit_operation
        WHERE source = 'import' AND "user" = 'finance@example.com'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      leaf_count: 2,
      user: 'finance@example.com',
      scope: {
        import: true,
        cube: 'DEMAND',
        file: 'late_actuals.csv',
        fromPeriod: 'Y2025-W02',
        toPeriod: 'Y2026-W10',
        closedPeriodCells: 1,
      },
    });
    expect(Number(audit.rows[0]?.new_aggregate)).toBeCloseTo(987654.5 + 41, 6);
    expect(Number(audit.rows[0]?.old_aggregate)).toBeGreaterThanOrEqual(0);
  });

  it('keeps an import_job row up to date', async () => {
    const job = await database!.pool.query<{ id: string }>(
      `INSERT INTO import_job (type, status) VALUES ('values', 'pending') RETURNING id`,
    );
    const id = job.rows[0]?.id ?? '';
    const ok = await service.importValues(
      'DEMAND',
      textSource(
        'x.csv',
        'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W11\nBASELINE,P50,SKU-001,SIT-06,5\n',
      ),
      { jobId: id },
    );
    expect(ok.ok).toBe(true);
    const done = await database!.pool.query<{
      status: string;
      report: { ok: boolean };
      started_at: Date | null;
      finished_at: Date | null;
    }>('SELECT status, report, started_at, finished_at FROM import_job WHERE id = $1', [id]);
    expect(done.rows[0]).toMatchObject({ status: 'succeeded', report: { ok: true } });
    expect(done.rows[0]?.started_at).not.toBeNull();
    expect(done.rows[0]?.finished_at).not.toBeNull();

    const failedJob = await database!.pool.query<{ id: string }>(
      `INSERT INTO import_job (type, status) VALUES ('values', 'pending') RETURNING id`,
    );
    const failed = await service.importValues(
      'DEMAND',
      textSource(
        'y.csv',
        'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W11\nNOPE,P50,SKU-001,SIT-06,5\n',
      ),
      { jobId: failedJob.rows[0]?.id ?? '' },
    );
    expect(failed.ok).toBe(false);
    const row = await database!.pool.query<{ status: string; report: { totalIssues: number } }>(
      'SELECT status, report FROM import_job WHERE id = $1',
      [failedJob.rows[0]?.id],
    );
    expect(row.rows[0]).toMatchObject({ status: 'failed', report: { totalIssues: 1 } });
  });
});

describe.skipIf(database === undefined)('import service: validation aborts the merge', () => {
  let db: TestDatabase;
  let service: ImportService;
  let members: string;
  let demandIntersections: string;
  let demandValues: string;

  beforeAll(async () => {
    db = (await createTestDatabase())!;
    await loadFixtureModel(db.pool, FIXTURE);
    service = new ImportService(db.pool);
    await importAll(service);
    members = await fixtureText('members.csv');
    demandIntersections = await fixtureText('intersections_demand.csv');
    demandValues = await fixtureText('values_demand.csv');
  });
  afterAll(async () => {
    await db.drop();
  });

  async function snapshot(): Promise<string> {
    const result = await db.pool.query<{ s: string }>(
      `SELECT (SELECT count(*) FROM member) || '/' || (SELECT count(*) FROM dimension_level) || '/' ||
              (SELECT count(*) FROM intersection) || '/' || (SELECT count(*) FROM planning_value) || '/' ||
              (SELECT sum(version) FROM scenario_version) || '/' || (SELECT count(*) FROM edit_operation) || '/' ||
              (SELECT version FROM model_version) AS s`,
    );
    return result.rows[0]?.s ?? '';
  }

  async function expectRejected<
    T extends {
      ok: boolean;
      issues: ReadonlyArray<{ row: number; reason: string; column?: string }>;
    },
  >(run: () => Promise<T>): Promise<T> {
    const before = await snapshot();
    const report = await run();
    expect(report.ok).toBe(false);
    expect(await snapshot()).toBe(before);
    return report;
  }

  const memberImport = (text: string, levels?: string) =>
    service.importMembers({
      members: textSource('members.csv', text),
      ...(levels === undefined ? {} : { levels: textSource('levels.csv', levels) }),
    });

  it('reports an unknown dimension code', async () => {
    const report = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nNOPE,A,A,,0,1,\n',
      ),
    );
    expect(report.issues).toEqual([
      {
        file: 'members.csv',
        row: 2,
        column: 'dimension_code',
        reason: 'unknown dimension code "NOPE"',
      },
    ]);
  });

  it('refuses the time dimension and the reserved code ALL', async () => {
    const report = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nTIME,X,X,,0,1,\nPRODUCT,ALL,All again,,0,1,\n',
      ),
    );
    expect(report.issues.map((issue) => issue.reason)).toEqual([
      expect.stringContaining('time dimension'),
      expect.stringContaining('reserved'),
    ]);
  });

  it('reports orphans with their row numbers', async () => {
    const report = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nPRODUCT,NEW-1,New,GHOST,1,1,\nPRODUCT,NEW-2,New 2,ALSO-GHOST,1,2,\n',
      ),
    );
    expect(report.issues).toHaveLength(2);
    expect(report.issues[0]).toMatchObject({
      row: 2,
      column: 'parent_code',
      reason: expect.stringContaining('orphan: parent "GHOST"'),
    });
    expect(report.issues[1]).toMatchObject({ row: 3 });
  });

  it('reports cycles', async () => {
    const report = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nPRODUCT,C-A,A,C-B,1,1,\nPRODUCT,C-B,B,C-A,1,2,\nPRODUCT,C-S,Self,C-S,1,3,\n',
      ),
    );
    const cycles = report.issues.filter((issue) => issue.reason.startsWith('cycle'));
    expect(cycles.map((issue) => issue.row)).toEqual([2, 3, 4]);
  });

  it('reports level and depth inconsistencies', async () => {
    const report = await expectRejected(() =>
      memberImport(
        [
          'dimension_code,code,name,parent_code,depth,sort_order,attributes',
          'PRODUCT,D-1,Top at wrong depth,,2,1,',
          'PRODUCT,D-2,Child at wrong depth,CAT-01,3,1,',
          'PRODUCT,D-3,Depth without level,CAT-01,7,1,',
          '',
        ].join('\n'),
      ),
    );
    const reasons = report.issues.map((issue) => `${issue.row}:${issue.reason}`);
    expect(reasons).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^2:depth 2 is wrong for a member without a parent/),
        expect.stringMatching(
          /^3:depth 3 is wrong: its parent "CAT-01" is at depth 0, so it must be 1/,
        ),
        expect.stringMatching(/^4:no level is defined at depth 7/),
      ]),
    );
  });

  it('reports duplicate members, bad numbers and bad attributes with the row', async () => {
    const report = await expectRejected(() =>
      memberImport(
        [
          'dimension_code,code,name,parent_code,depth,sort_order,attributes',
          'PRODUCT,DUP,One,,0,1,',
          'PRODUCT,DUP,Two,,0,2,',
          'PRODUCT,BAD-DEPTH,Bad,,x,1,',
          'PRODUCT,BAD-JSON,Bad,,0,1,{nope',
          'PRODUCT,NESTED,Bad,,0,1,"{""a"":{""b"":1}}"',
          'PRODUCT,SHORT',
          '',
        ].join('\n'),
      ),
    );
    expect(report.issues.map((issue) => issue.row)).toEqual([4, 5, 6, 7]);
    expect(report.issues[0]?.reason).toContain('depth must be a whole number');
    expect(report.issues[1]?.reason).toContain('JSON object');
    expect(report.issues[2]?.reason).toContain('string, number, boolean or null');
    expect(report.issues[3]?.reason).toContain('expected 7 fields, found 2');
  });

  it('rejects a header that does not match', async () => {
    const report = await expectRejected(() => memberImport('code,name\nA,B\n'));
    expect(report.issues).toEqual([
      {
        file: 'members.csv',
        row: 1,
        reason: expect.stringContaining('expected the columns dimension_code'),
      },
    ]);
    const empty = await expectRejected(() => memberImport(''));
    expect(empty.issues[0]).toMatchObject({ row: 0 });
  });

  it('rejects level names and depths that conflict with the model', async () => {
    const report = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\n',
        'dimension_code,depth,name\nPRODUCT,0,Renamed\nPRODUCT,9,Category\nPRODUCT,8,Twice\nPRODUCT,7,Twice\nPRODUCT,7,Other\n',
      ),
    );
    expect(report.issues.map((issue) => issue.reason)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('depth 0 of "PRODUCT" is already named "Category"'),
        expect.stringContaining('level name "Category" of "PRODUCT" is already used at depth 0'),
        expect.stringContaining('level name "Twice" of "PRODUCT" is already used at depth 8'),
        expect.stringContaining('level depth 7 of "PRODUCT" is already listed on row 5'),
      ]),
    );
  });

  it('refuses to change the level of a member that has children, or to add children to an intersection member', async () => {
    const level = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nPRODUCT,FAM-01,Moved,,0,1,\n',
      ),
    );
    expect(level.issues.map((issue) => issue.reason)).toEqual(
      expect.arrayContaining([expect.stringContaining('has children, so its level cannot change')]),
    );
    const leaf = await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nPRODUCT,BELOW-SKU,Below,SKU-001,4,1,\n',
        'dimension_code,depth,name\nPRODUCT,4,Extra\n',
      ),
    );
    expect(leaf.issues.map((issue) => issue.reason)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('used by intersections and cannot get children'),
      ]),
    );
  });

  it('reports every offending row, capped, and still counts the rest', async () => {
    const lines = ['dimension_code,code,name,parent_code,depth,sort_order,attributes'];
    for (let index = 0; index < 50; index += 1) {
      lines.push(`PRODUCT,ORPHAN-${index},Orphan,GHOST,1,${index},`);
    }
    const report = await expectRejected(() =>
      service.importMembers(
        { members: textSource('members.csv', `${lines.join('\n')}\n`) },
        { maxIssues: 10 },
      ),
    );
    expect(report.issues).toHaveLength(10);
    expect(report.totalIssues).toBe(50);
    expect(report.truncated).toBe(true);
    expect(report.issues.map((issue) => issue.row)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('does not merge any row when one row is invalid', async () => {
    await expectRejected(() =>
      memberImport(
        'dimension_code,code,name,parent_code,depth,sort_order,attributes\nPRODUCT,FINE-ONE,Fine,,0,99,\nPRODUCT,BROKEN,Broken,GHOST,1,1,\n',
      ),
    );
    expect(await count(db, `SELECT count(*) AS n FROM member WHERE code = 'FINE-ONE'`)).toBe(0);
  });

  it('merges updates to existing members and new members under existing parents', async () => {
    const report = await memberImport(
      [
        'dimension_code,code,name,parent_code,depth,sort_order,attributes',
        'PRODUCT,CAT-01,Renamed category,,0,1,"{""tier"":""A""}"',
        'PRODUCT,NEW-FAM,New family,CAT-01,1,9,',
        '',
      ].join('\n'),
    );
    expect(report).toMatchObject({ ok: true, stats: { membersCreated: 1, membersUpdated: 1 } });
    const row = await db.pool.query<{ name: string; attributes: { tier: string } }>(
      `SELECT name, attributes FROM member WHERE code = 'CAT-01'`,
    );
    expect(row.rows[0]).toMatchObject({ name: 'Renamed category', attributes: { tier: 'A' } });
    expect(
      await count(db, `SELECT count(*) AS n FROM member WHERE code = 'NEW-FAM' AND is_leaf`),
    ).toBe(1);
    // Put it back so later tests see the fixture.
    await service.importMembers({ members: textSource('members.csv', members) });
  });

  it('reports an unknown cube', async () => {
    const report = await service.importIntersections('NOPE', textSource('i.csv', 'A\n1\n'));
    expect(report).toMatchObject({
      ok: false,
      issues: [{ row: 0, reason: 'unknown cube "NOPE"' }],
    });
  });

  it('rejects intersections with unknown, non-leaf and duplicate members', async () => {
    const report = await expectRejected(() =>
      service.importIntersections(
        'DEMAND',
        textSource(
          'intersections_demand.csv',
          [
            'PRODUCT,LOCATION',
            'GHOST,SIT-06',
            'FAM-01,SIT-06',
            'SKU-001,ALL',
            'SKU-001,SIT-06',
            'SKU-001,SIT-06',
            'SKU-002,SIT-06',
            '',
          ].join('\n'),
        ),
      ),
    );
    expect(
      report.issues.map((issue) => `${issue.row}:${issue.column ?? ''}:${issue.reason}`),
    ).toEqual([
      '2:PRODUCT:unknown member code "GHOST" in dimension "PRODUCT"',
      '3:PRODUCT:member "FAM-01" of "PRODUCT" is not a leaf member: intersections use leaf members only',
      '4:LOCATION:"ALL" is the system root of "LOCATION" and cannot be part of an intersection',
      '6::duplicate of row 5',
    ]);
  });

  it('accepts intersection columns in any order and rejects a wrong header', async () => {
    const swapped = await service.importIntersections(
      'DEMAND',
      textSource('swapped.csv', 'LOCATION,PRODUCT\nSIT-06,SKU-001\n'),
    );
    expect(swapped).toMatchObject({
      ok: true,
      stats: { intersectionsCreated: 0, intersectionsExisting: 1 },
    });
    const wrong = await expectRejected(() =>
      service.importIntersections(
        'DEMAND',
        textSource('w.csv', 'PRODUCT,REGION\nSKU-001,SIT-06\n'),
      ),
    );
    expect(wrong.issues[0]?.reason).toContain(
      'expected one column per cube dimension (PRODUCT, LOCATION)',
    );
  });

  it('rejects value rows with unknown scenarios, measures, members, periods and numbers', async () => {
    const header = 'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W01,Y2026-W02';
    const report = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource(
          'v.csv',
          [
            header,
            'NOPE,P50,SKU-001,SIT-06,1,2',
            'BASELINE,GHOST,SKU-001,SIT-06,1,2',
            'BASELINE,AVG_SELLING_PRICE,SKU-001,SIT-06,1,2',
            'BASELINE,P50,GHOST,SIT-06,1,2',
            'BASELINE,P50,SKU-001,SIT-06,abc,2',
            'BASELINE,P50,SKU-001,SIT-06,1.1234567,2',
            'BASELINE,P50,SKU-001,SIT-06,1',
            '',
          ].join('\n'),
        ),
      ),
    );
    expect(report.issues.map((issue) => `${issue.row}:${issue.reason}`)).toEqual([
      '6:Y2026-W01: "abc" is not a decimal number (up to 12 whole digits and 6 decimals)',
      '7:Y2026-W01: "1.1234567" is not a decimal number (up to 12 whole digits and 6 decimals)',
      '8:expected 6 fields, found 5',
    ]);
  });

  it('reports row-level lookups once the file is well formed', async () => {
    const header = 'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W01';
    const report = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource(
          'v.csv',
          [
            header,
            'NOPE,P50,SKU-001,SIT-06,1',
            'BASELINE,GHOST,SKU-001,SIT-06,1',
            'BASELINE,AVG_SELLING_PRICE,SKU-001,SIT-06,1',
            'BASELINE,P50,GHOST,SIT-06,1',
            'BASELINE,P50,SKU-001,SIT-06,1',
            'BASELINE,P50,SKU-001,SIT-06,2',
            '',
          ].join('\n'),
        ),
      ),
    );
    const reasons = report.issues.map((issue) => `${issue.row}:${issue.reason}`);
    expect(reasons).toEqual(
      expect.arrayContaining([
        '2:unknown scenario code "NOPE"',
        '3:unknown measure code "GHOST"',
        '4:measure "AVG_SELLING_PRICE" does not belong to cube "DEMAND"',
        '5:unknown member code "GHOST" in dimension "PRODUCT"',
      ]),
    );
  });

  it('reports a missing intersection and duplicate value rows', async () => {
    const found = await db.pool.query<{ p: string; l: string }>(
      `SELECT p.code AS p, l.code AS l FROM member p, member l
        WHERE p.code LIKE 'SKU-%' AND l.code LIKE 'SIT-%'
          AND NOT EXISTS (SELECT 1 FROM intersection i WHERE i.member_ids = ARRAY[p.id, l.id])
        LIMIT 1`,
    );
    const missing = found.rows[0];
    expect(missing).toBeDefined();
    const report = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource(
          'v.csv',
          [
            'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W01',
            `BASELINE,P50,${missing?.p},${missing?.l},1`,
            'BASELINE,P50,SKU-001,SIT-06,1',
            'BASELINE,P50,SKU-001,SIT-06,2',
            '',
          ].join('\n'),
        ),
      ),
    );
    expect(report.issues.map((issue) => `${issue.row}:${issue.reason}`)).toEqual([
      expect.stringMatching(/^2:no intersection for \(.*\): import the intersections first$/),
      '4:duplicate of row 3',
    ]);
  });

  it('rejects unknown and non-week period columns in the header', async () => {
    const report = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource(
          'v.csv',
          'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W01,Y2099-W01,Y2026-M01\nBASELINE,P50,SKU-001,SIT-06,1,2,3\n',
        ),
      ),
    );
    expect(report.issues.map((issue) => `${issue.row}:${issue.column}:${issue.reason}`)).toEqual([
      '1:Y2099-W01:unknown period "Y2099-W01": it is not in the time dimension',
      '1:Y2026-M01:"Y2026-M01" is not a week: values are stored per week',
    ]);
  });

  it('rejects an archived scenario and a header without week columns', async () => {
    await db.pool.query(
      `INSERT INTO scenario (code, name, status) VALUES ('OLD', 'Old', 'archived')`,
    );
    const archived = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource(
          'v.csv',
          'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W01\nOLD,P50,SKU-001,SIT-06,1\n',
        ),
      ),
    );
    expect(archived.issues[0]?.reason).toBe('scenario "OLD" is archived');
    const noWeeks = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource('v.csv', 'scenario_code,measure_code,PRODUCT,LOCATION\n'),
      ),
    );
    expect(noWeeks.issues[0]?.reason).toBe('the file has no week columns');
    const repeated = await expectRejected(() =>
      service.importValues(
        'DEMAND',
        textSource('v.csv', 'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W01,Y2026-W01\n'),
      ),
    );
    expect(repeated.issues[0]?.reason).toContain('appears more than once');
  });

  it('does not clear stored values for empty cells', async () => {
    const before = await count(db, 'SELECT count(*) AS n FROM planning_value');
    const report = await service.importValues(
      'DEMAND',
      textSource(
        'blank.csv',
        'scenario_code,measure_code,PRODUCT,LOCATION,Y2026-W12\nBASELINE,P50,SKU-001,SIT-06,\n',
      ),
    );
    expect(report).toMatchObject({ ok: true, stats: { cellsInFile: 0 }, scenarioVersions: {} });
    expect(await count(db, 'SELECT count(*) AS n FROM planning_value')).toBe(before);
  });

  it('refuses files that cannot finish within the Lambda limit, before reading them', async () => {
    const huge: CsvSource = {
      name: 'huge.csv',
      bytes: LAMBDA_MAX_BYTES + 1,
      open: () => {
        throw new Error('the pre-check must not open the file');
      },
    };
    const report = await expectRejected(() =>
      service.importValues('DEMAND', huge, { limit: 'lambda' }),
    );
    expect(report.issues[0]).toMatchObject({
      file: 'huge.csv',
      row: 0,
      reason: expect.stringContaining('15-minute import limit'),
    });
    // The same file is accepted by the CLI path (no limit), which then fails reading it.
  });

  it('validates the full demand fixture text unchanged (control)', async () => {
    const report = await service.importValues(
      'DEMAND',
      textSource('values_demand.csv', demandValues),
    );
    expect(report).toMatchObject({ ok: true, stats: { cellsCreated: 0, cellsUpdated: 0 } });
    const intersections = await service.importIntersections(
      'DEMAND',
      textSource('i.csv', demandIntersections),
    );
    expect(intersections.ok).toBe(true);
  });
});
