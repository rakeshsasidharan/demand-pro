import type { AttributeValue, Worksheet } from '@demandpro/domain';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../db/test_database';
import { MemoryBlobStore, MemoryLogStore } from '../event_log/memory_stores';
import { genesis } from '../event_log/test_support';
import { loadCubeMeasures } from '../model/measures';
import { ACTOR, buildFixture, modelVersion, type Fixture } from '../model/test_support';
import { loadTimeConfiguration } from '../model/time_configuration';
import { loadWorksheet } from '../model/worksheets';
import { ReadService } from '../read/read_service';
import {
  encodeDocument,
  ID_KINDS,
  modelDocumentKey,
  type DocumentDimension,
  type MemberColumns,
  type ModelDocument,
} from './document';
import { DocumentReadService } from './document_read_service';
import { ModelCache } from './loaded_model';
import { validateDocument } from './validate_document';

/**
 * Today's responses are the fixtures (#145): the model built through the PostgreSQL service is
 * read into a model document, and every read endpoint must answer the same over the document as
 * the PostgreSQL `ReadService` does.
 */

const database: TestDatabase | undefined = await createTestDatabase();

const TABLES: Record<(typeof ID_KINDS)[number], string> = {
  dimension: 'dimension',
  level: 'dimension_level',
  member: 'member',
  cube: 'cube',
  intersection: 'intersection',
  measure: 'measure',
  worksheet: 'worksheet',
  scenario: 'scenario',
};

/** The PostgreSQL model as a model document at its `model_version`. */
async function documentFromDatabase(client: pg.PoolClient): Promise<ModelDocument> {
  const version = await client.query<{ v: string }>(
    'SELECT version::text AS v FROM model_version WHERE id = 1',
  );
  const nextId = {} as ModelDocument['nextId'];
  for (const kind of ID_KINDS) {
    const max = await client.query<{ n: string }>(
      `SELECT (coalesce(max(id), 0) + 1)::text AS n FROM ${TABLES[kind]}`,
    );
    nextId[kind] = Number(max.rows[0]?.n ?? '1');
  }

  const dimensions: DocumentDimension[] = [];
  const dimensionRows = await client.query<{
    id: string;
    code: string;
    name: string;
    kind: 'standard' | 'time';
  }>('SELECT id::text, code, name, kind FROM dimension ORDER BY id');
  for (const row of dimensionRows.rows) {
    const levels = await client.query<{ id: string; name: string; depth: number }>(
      'SELECT id::text, name, depth FROM dimension_level WHERE dimension_id = $1 ORDER BY depth',
      [row.id],
    );
    const memberRows = await client.query<{
      id: string;
      code: string;
      name: string;
      parent_id: string | null;
      level_id: string | null;
      sort_order: number;
      attributes: Record<string, AttributeValue> | null;
      start_date: string | null;
      end_date: string | null;
      status: 'open' | 'closed' | null;
    }>(
      `SELECT id::text, code, name, parent_id::text, level_id::text, sort_order, attributes,
              start_date::text, end_date::text, status
         FROM member WHERE dimension_id = $1 ORDER BY parent_id NULLS FIRST, id`,
      [row.id],
    );
    const names = new Set(memberRows.rows.flatMap((m) => Object.keys(m.attributes ?? {})));
    const members: MemberColumns = {
      ids: memberRows.rows.map((m) => m.id),
      codes: memberRows.rows.map((m) => m.code),
      names: memberRows.rows.map((m) => m.name),
      parentIds: memberRows.rows.map((m) => m.parent_id),
      levelIds: memberRows.rows.map((m) => m.level_id),
      sortOrders: memberRows.rows.map((m) => m.sort_order),
      attributes: Object.fromEntries(
        [...names].map((name) => [name, memberRows.rows.map((m) => m.attributes?.[name] ?? null)]),
      ),
      ...(row.kind === 'time'
        ? {
            startDates: memberRows.rows.map((m) => m.start_date),
            endDates: memberRows.rows.map((m) => m.end_date),
            statuses: memberRows.rows.map((m) => m.status),
          }
        : {}),
    };
    dimensions.push({ ...row, levels: levels.rows, members });
  }

  const cubeRows = await client.query<{ id: string; code: string; name: string }>(
    'SELECT id::text, code, name FROM cube ORDER BY id',
  );
  const cubes: ModelDocument['cubes'] = [];
  const measures: ModelDocument['measures'] = [];
  for (const cube of cubeRows.rows) {
    const dimensionIds = (
      await client.query<{ id: string }>(
        'SELECT dimension_id::text AS id FROM cube_dimension WHERE cube_id = $1 ORDER BY position',
        [cube.id],
      )
    ).rows.map((d) => d.id);
    const intersections = await client.query<{ id: string; member_ids: string[] }>(
      'SELECT id::text, member_ids::text[] FROM intersection WHERE cube_id = $1 ORDER BY id',
      [cube.id],
    );
    cubes.push({
      ...cube,
      dimensionIds,
      intersections: {
        ids: intersections.rows.map((i) => i.id),
        members: dimensionIds.map((_, d) =>
          intersections.rows.map((i) => i.member_ids[d] as string),
        ),
      },
    });
    measures.push(...(await loadCubeMeasures(client, cube.id)));
  }

  const worksheets: Worksheet[] = [];
  for (const { id } of (
    await client.query<{ id: string }>('SELECT id::text FROM worksheet ORDER BY id')
  ).rows) {
    worksheets.push(await loadWorksheet(client, id));
  }
  const scenarios = await client.query<{
    id: string;
    code: string;
    name: string;
    is_default: boolean;
    status: 'active' | 'archived';
  }>('SELECT id::text, code, name, is_default, status FROM scenario ORDER BY id');
  const time = await loadTimeConfiguration(client);
  if (time === undefined) {
    throw new Error('the fixture configures the time dimension');
  }
  return {
    format: 1,
    modelVersion: Number(version.rows[0]?.v ?? '0'),
    nextId,
    time,
    dimensions,
    cubes,
    measures,
    worksheets,
    scenarios: scenarios.rows.map((s) => ({
      id: s.id,
      code: s.code,
      name: s.name,
      isDefault: s.is_default,
      status: s.status,
    })),
  };
}

describe.skipIf(database === undefined)('read responses over the model document', () => {
  const pool = database?.pool as NonNullable<typeof database>['pool'];
  let fixture: Fixture;
  let document: ModelDocument;
  let sql: ReadService;
  let documents: DocumentReadService;

  beforeAll(async () => {
    fixture = await buildFixture(pool, 'PA_');
    await fixture.service.createWorksheet(ACTOR, {
      name: 'PA sheet',
      rowDimensionIds: [fixture.productId, fixture.locationId],
      slicerDimensionIds: [],
      measureIds: [fixture.unitsId],
      horizon: {
        startPeriodId: fixture.weekIds[0] as string,
        endPeriodId: fixture.weekIds[5] as string,
      },
      defaultView: { rowDepths: { [fixture.productId]: 1 }, timeDepth: 1 },
      hideNonDimensionedMeasures: false,
    });
    await fixture.service.createScenario(ACTOR, { code: 'PA_UP', name: 'PA upside' });
    const client = await pool.connect();
    try {
      document = await documentFromDatabase(client);
    } finally {
      client.release();
    }
    validateDocument(document);

    const log = new MemoryLogStore({ initialModelVersion: document.modelVersion - 1 });
    const blobs = new MemoryBlobStore();
    const modelKey = modelDocumentKey('parity');
    await blobs.putIfAbsent(modelKey, await encodeDocument(document));
    await log.switchModel({
      expectedHead: document.modelVersion - 1,
      nextHead: { version: document.modelVersion, modelKey },
      entries: document.scenarios.map((s) => ({
        ...genesis(s.id, document.modelVersion),
        modelKey,
      })),
    });
    sql = new ReadService(pool);
    documents = new DocumentReadService({ log, cache: new ModelCache(blobs) });
  });

  afterAll(async () => {
    await database?.drop();
  });

  it('reads the same model version', async () => {
    expect(await documents.currentModelVersion()).toBe(await modelVersion(pool));
  });

  it('answers GET /model the same', async () => {
    expect(await documents.getModel()).toEqual(await sql.getModel());
  });

  it('answers GET /dimensions/:id/members the same for every dimension', async () => {
    for (const dimension of document.dimensions) {
      expect(await documents.getMembers(dimension.id)).toEqual(await sql.getMembers(dimension.id));
    }
  });

  it('answers GET /cubes/:id/intersections the same', async () => {
    for (const cube of document.cubes) {
      expect(await documents.getIntersections(cube.id)).toEqual(
        await sql.getIntersections(cube.id),
      );
    }
  });

  it('answers GET /worksheets and GET /worksheets/:id the same', async () => {
    expect(await documents.listWorksheets()).toEqual(await sql.listWorksheets());
    for (const worksheet of document.worksheets) {
      expect(await documents.getWorksheet(worksheet.id)).toEqual(
        await sql.getWorksheet(worksheet.id),
      );
    }
  });
});
