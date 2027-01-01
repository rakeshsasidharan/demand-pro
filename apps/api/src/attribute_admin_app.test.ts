import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import type { AttributeCellQueryResult, AttributeMembersPayload } from '@demandpro/domain';
import type { FastifyInstance } from 'fastify';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { historyFixture } from './attribute_history/test_support';
import { registerAuthorization, requireAdmin } from './auth/authorization';
import { registerSessionAuth } from './auth/session_auth';
import { MemoryReasonStore } from './cells/reason_store';
import { attributeStateOf } from './cells';
import { createDocumentServices, type DocumentStores } from './document_app';
import { memoryStores } from './document_test_support';
import { MemoryAuditStore, MemoryBlobStore, MemoryLogStore } from './event_log/memory_stores';
import { genesis } from './event_log/test_support';
import { MemoryStore } from './import_jobs/test_support';
import { ImportJobRunner } from './import_pipeline/import_job_runner';
import { ImportPipeline } from './import_pipeline/import_pipeline';
import { MemoryImportJobStore } from './import_pipeline/memory_job_store';
import {
  decodeAnyDocument,
  decodeIndexColumn,
  isAttributeDocument,
} from './model_document/attribute_document';
import {
  encodeAttributeDocument,
  type AttributeModelDocument,
  type StandardAttributeDimension,
  type TimeAttributeDimension,
} from './model_document/attribute_document';
import { convertToAttributes } from './model_document/convert_attributes';
import { modelDocumentKey } from './model_document/document';
import { exportMainItems } from './model_document/items_import';
import { exportAttributeValues } from './model_document/values_import';
import { buildDemoDocument } from './model_document/test_support';
import { seedDemoModel } from './seed/seed_model';
import { buildAttributeLoadedCube } from './attribute_cube/attribute_state';
import { ScenarioCubesMachine } from './cube';
import { sealBody } from './event_log/stored_format';

/**
 * #244 through the running API (`buildApp` over the stores, with the session and admin checks):
 * the attribute admin routes, the `items` import job and the main items payload are served when
 * the head model is in the attribute format, next to the tree routes on the same paths.
 */

const KEYS = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
})();
const ORIGIN = 'https://demandpro.example.dev';
const ADMIN = 'admin@example.test';
const ADMIN_HEADERS = {
  cookie: `${SESSION_COOKIE}=${signSessionToken(KEYS.privatePem, { email: ADMIN, role: 'admin' })}`,
  [CSRF_HEADER]: '1',
  origin: ORIGIN,
};

interface Env {
  readonly app: FastifyInstance;
  readonly stores: DocumentStores & { log: MemoryLogStore; blobs: MemoryBlobStore };
  readonly uploads: MemoryStore;
  readonly runner: ImportJobRunner;
}

let env: Env | undefined;
afterEach(async () => {
  await env?.app.close();
  env = undefined;
});

/** The stores with `document` as model version 1, each scenario from a base with `values`. */
async function attributeStores(
  source: AttributeModelDocument,
  values?: ReadonlyMap<string, ReadonlyMap<string, Float64Array>>,
): Promise<Env['stores']> {
  const document: AttributeModelDocument = { ...source, modelVersion: 1 };
  const log = new MemoryLogStore({ initialModelVersion: 0 });
  const blobs = new MemoryBlobStore();
  const modelKey = modelDocumentKey('v1');
  const modelBytes = await encodeAttributeDocument(document);
  await blobs.putIfAbsent(modelKey, modelBytes);
  const machine = new ScenarioCubesMachine();
  const entries = [];
  for (const scenario of document.scenarios) {
    let blobKey: string | undefined;
    if (values !== undefined) {
      blobKey = `bases/${scenario.id}/seed.bin`;
      const cubes = new Map(
        document.cubes.map((cube) => [
          cube.id,
          buildAttributeLoadedCube(document, cube.id, values.get(cube.id)),
        ]),
      );
      await blobs.putIfAbsent(
        blobKey,
        sealBody(
          machine.encode({ kind: 'attribute', document, cubes, modelBytes, catchUpCells: 0 }),
        ),
      );
    }
    entries.push({ ...genesis(scenario.id, 1, blobKey), modelKey });
  }
  await log.switchModel({ expectedHead: 0, nextHead: { version: 1, modelKey }, entries });
  return {
    log,
    blobs,
    audit: new MemoryAuditStore(),
    reasons: new MemoryReasonStore(),
    jobs: new MemoryImportJobStore(),
  };
}

/** The app as `server.ts` builds it, with the dev admin session and the import runner. */
async function start(stores: Env['stores']): Promise<Env> {
  const uploads = new MemoryStore();
  const app = buildApp(
    {},
    {
      stores,
      imports: {
        store: uploads,
        authorize: requireAdmin,
        resolveUser: (request) => request.user?.email ?? request.sessionUser?.email ?? null,
      },
    },
  );
  registerSessionAuth(app, { mode: 'session', publicKeyPem: KEYS.publicPem, appOrigin: ORIGIN });
  registerAuthorization(app);
  await app.ready();
  const services = createDocumentServices(stores);
  const runner = new ImportJobRunner({
    jobs: stores.jobs,
    pipeline: new ImportPipeline({
      models: services.models,
      scenarios: services.scenarios,
      machine: services.machine,
      documents: services.attributeModels.documents,
      attributeModel: services.attributeModels,
    }),
    attributeModel: services.attributeModels,
    store: uploads,
  });
  env = { app, stores, uploads, runner };
  return env;
}

async function call(
  e: Env,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT',
  url: string,
  payload?: unknown,
): Promise<{ status: number; body: Record<string, unknown> & { error?: { code: string } } }> {
  const response = await e.app.inject({
    method,
    url,
    headers: ADMIN_HEADERS,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return {
    status: response.statusCode,
    body: response.body === '' ? {} : (response.json() as Record<string, never>),
  };
}

/** Uploads a file through `POST /api/admin/imports`, runs the job as the S3 event does, reads it. */
async function importFile(
  e: Env,
  request: Record<string, unknown>,
  text: string,
): Promise<{ status: string; report: { ok: boolean; issues: { reason: string }[] } }> {
  const created = await call(e, 'POST', '/api/admin/imports', {
    ...request,
    sizeBytes: Buffer.byteLength(text),
  });
  expect(created.status).toBe(201);
  const importId = created.body['importId'] as string;
  const job = await e.stores.jobs.get(importId);
  e.uploads.files.set(job?.s3Key as string, text);
  await e.runner.run(importId);
  const read = await call(e, 'GET', `/api/admin/imports/${importId}`);
  return read.body as never;
}

const HARDWARE = fileURLToPath(
  new URL('../../../tools/datagen/fixtures/hardware/', import.meta.url),
);

/** The hardware demo as the seed writes it: the attribute format, straight from its main items files. */
async function hardwareDocument(): Promise<AttributeModelDocument> {
  const stores: DocumentStores = {
    log: new MemoryLogStore({ initialModelVersion: 0 }),
    blobs: new MemoryBlobStore(),
    audit: new MemoryAuditStore(),
    reasons: new MemoryReasonStore(),
    jobs: new MemoryImportJobStore(),
  };
  await seedDemoModel(stores, { directory: HARDWARE });
  const head = await stores.log.modelHead();
  const document = await decodeAnyDocument(
    'hardware',
    (await stores.blobs.get(head.modelKey as string)) as Uint8Array,
  );
  if (!isAttributeDocument(document)) {
    throw new Error('the seeded hardware model is not in the attribute format');
  }
  return document;
}

function standard(document: AttributeModelDocument): StandardAttributeDimension[] {
  return document.dimensions.filter(
    (dimension): dimension is StandardAttributeDimension => dimension.kind === 'standard',
  );
}

/** The value code of each main item for an attribute code, from the compact payload. */
function valueCodes(payload: AttributeMembersPayload, attributeCode: string): string[] {
  const attribute = payload.attributes.find((candidate) => candidate.code === attributeCode);
  if (attribute === undefined) {
    throw new Error(`no attribute ${attributeCode}`);
  }
  return Array.from(
    decodeIndexColumn(attribute.valueIndex),
    (at) => attribute.values.codes[at] as string,
  );
}

describe('the attribute admin routes in the running API (#244)', () => {
  it('loads the hardware demo from a main items file per dimension', async () => {
    const hardware = await hardwareDocument();
    const files = standard(hardware).map((dimension) => ({
      dimension,
      file: exportMainItems(hardware, dimension.id),
    }));
    // A new environment: the hardware model's time and scenarios, without its dimensions.
    const empty: AttributeModelDocument = {
      ...hardware,
      dimensions: hardware.dimensions.filter((dimension) => dimension.kind === 'time'),
      cubes: [],
      measures: [],
      worksheets: [],
      legacyScopes: [],
    };
    const e = await start(await attributeStores(empty));

    for (const { dimension, file } of files) {
      const created = await call(e, 'POST', '/api/admin/dimensions', {
        code: dimension.code,
        name: dimension.name,
        mainItemName: dimension.mainItem.name,
      });
      expect(created, dimension.code).toMatchObject({ status: 201 });
      // The main items file adds no value (#264): each attribute and its value list come first.
      const dimensionPath = `/api/admin/dimensions/${(created.body['data'] as { id: string }).id}`;
      for (const attribute of dimension.attributes) {
        const added = await call(e, 'POST', `${dimensionPath}/attributes`, {
          code: attribute.code,
          name: attribute.name,
        });
        expect(added, attribute.code).toMatchObject({ status: 201 });
        const attributeId = (
          added.body['data'] as { attributes: { id: string; code: string }[] }
        ).attributes.find((candidate) => candidate.code === attribute.code)?.id;
        const listed = await call(
          e,
          'POST',
          `${dimensionPath}/attributes/${attributeId}/values:import`,
          {
            csv: exportAttributeValues(hardware, dimension.id, attribute.id),
            fileName: `${attribute.code.toLowerCase()}_values.csv`,
          },
        );
        expect(listed, attribute.code).toMatchObject({ status: 200 });
        expect(listed.body['data'], attribute.code).toMatchObject({ ok: true });
      }
      const job = await importFile(
        e,
        {
          type: 'items',
          fileName: `${dimension.code.toLowerCase()}_items.csv`,
          dimensionCode: dimension.code,
        },
        file,
      );
      expect(job.status, dimension.code).toBe('succeeded');
      expect(job.report.ok).toBe(true);

      const id = (created.body['data'] as { id: string }).id;
      const members = await e.app.inject({
        method: 'GET',
        url: `/api/dimensions/${id}/members`,
        headers: ADMIN_HEADERS,
      });
      expect(members.statusCode).toBe(200);
      expect(members.headers['etag']).toEqual(expect.any(String));
      const payload = members.json() as AttributeMembersPayload;
      expect(payload.codes).toEqual(dimension.mainItems.codes);
      expect(payload.names).toEqual(dimension.mainItems.names);
      expect(payload.attributes.map((attribute) => attribute.code)).toEqual(
        dimension.attributes.map((attribute) => attribute.code),
      );
      for (const attribute of dimension.attributes) {
        const column = dimension.mainItems.valueIndex[attribute.id] as Int32Array;
        expect(valueCodes(payload, attribute.code)).toEqual(
          Array.from(column, (at) => attribute.values.codes[at] as string),
        );
      }
    }
    const server = files.find(({ dimension }) => dimension.code === 'SERVER');
    expect(server?.file).toContain('ALTOS-COMPUTING');
  }, 60_000);

  it('fails an items job whose file has a value code not in its list, and changes nothing (#264)', async () => {
    const document = convertToAttributes(buildDemoDocument()).document;
    const [product] = standard(document) as [StandardAttributeDimension];
    const attribute = product.attributes[0] as StandardAttributeDimension['attributes'][number];
    const e = await start(await attributeStores(document));
    const head = (await e.stores.log.modelHead()).version;
    const job = await importFile(
      e,
      { type: 'items', fileName: 'items.csv', dimensionCode: product.code },
      `code,name,${attribute.code}\nP-UNKNOWN,Unknown,NO-SUCH-VALUE\n`,
    );
    expect(job.status).toBe('failed');
    expect(job.report.ok).toBe(false);
    expect(job.report.issues).toEqual([
      expect.objectContaining({
        row: 2,
        column: attribute.code,
        reason: `value NO-SUCH-VALUE is not in the list of attribute ${attribute.code}: add it on its value page or import its value file first`,
      }),
    ]);
    expect((await e.stores.log.modelHead()).version).toBe(head);
  }, 60_000);

  it('answers every D16 rule on attributes, values and main items over HTTP', async () => {
    const document = convertToAttributes(buildDemoDocument()).document;
    const [product] = standard(document) as [StandardAttributeDimension];
    const cube = document.cubes[0];
    const units = document.measures.find((measure) => measure.code === 'UNITS');
    if (cube === undefined || units === undefined) {
      throw new Error('the demo model has no cube');
    }
    // Every cell of the first intersection holds a value, so its main item has values.
    const loaded = buildAttributeLoadedCube(document, cube.id);
    const column = Float64Array.from(loaded.values.get(units.id) as Float64Array);
    column.fill(5, 0, loaded.structure.weekCount);
    const e = await start(
      await attributeStores(document, new Map([[cube.id, new Map([[units.id, column]])]])),
    );
    const firstItem = cube.intersections.members[
      document.cubes[0]?.dimensionIds.indexOf(product.id) ?? 0
    ]?.[0] as string;
    const used = document.worksheets[0]?.rows.find(
      (row) => row.dimensionId === product.id && row.attributeId !== product.mainItem.attributeId,
    );
    const attribute = product.attributes.find((candidate) => candidate.id === used?.attributeId);
    if (attribute === undefined) {
      throw new Error('the demo worksheet groups by no product attribute');
    }
    const base = `/api/admin/dimensions/${product.id}`;

    const withValues = await call(e, 'DELETE', `${base}/members/${firstItem}`);
    expect(withValues.status).toBe(409);
    expect(withValues.body.error?.code).toBe('model_constraint');

    const inWorksheet = await call(e, 'DELETE', `${base}/attributes/${attribute.id}`);
    expect(inWorksheet.status).toBe(409);
    expect(inWorksheet.body.error?.code).toBe('model_constraint');

    const inCube = await call(e, 'DELETE', base);
    expect(inCube.status).toBe(409);
    expect(inCube.body.error?.code).toBe('model_constraint');

    const badValue = await call(e, 'PATCH', `${base}/members/${firstItem}`, {
      values: { [attribute.id]: 'no-such-value' },
    });
    expect(badValue.status).toBe(422);
    expect(badValue.body.error?.code).toBe('model_invalid');

    const duplicate = await call(e, 'POST', `${base}/members`, {
      code: product.mainItems.codes[0],
      name: 'Again',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error?.code).toBe('duplicate');

    const duplicateAttribute = await call(e, 'POST', `${base}/attributes`, {
      code: attribute.code,
      name: 'Again',
    });
    expect(duplicateAttribute.status).toBe(409);

    // Nothing above changed the model.
    expect((await e.stores.log.modelHead()).version).toBe(1);

    // A change D16 allows goes through: a new main item, then its rename.
    const created = await call(e, 'POST', `${base}/members`, { code: 'P-NEW', name: 'New' });
    expect(created).toMatchObject({ status: 201, body: { modelVersion: 2 } });
    const id = (created.body['data'] as { id: string }).id;
    const renamed = await call(e, 'PATCH', `${base}/members/${id}`, { name: 'Renamed' });
    expect(renamed).toMatchObject({ status: 200, body: { modelVersion: 3 } });
    expect((await e.stores.log.modelHead()).change?.user).toBe(ADMIN);
  });

  it('has no tree-only routes, serves the time members and refuses a members import', async () => {
    const document = convertToAttributes(buildDemoDocument()).document;
    const e = await start(await attributeStores(document));
    const [product] = standard(document) as [StandardAttributeDimension];
    const levels = await call(e, 'POST', `/api/admin/dimensions/${product.id}/levels`, {
      name: 'Group',
    });
    expect(levels.status).toBe(404);
    const reorder = await call(e, 'POST', `/api/admin/dimensions/${product.id}/members:reorder`, {
      parentId: product.mainItems.ids[0],
      memberIds: product.mainItems.ids.slice(1, 3),
    });
    expect(reorder.status).toBe(404);

    const time = document.dimensions.find((dimension) => dimension.kind === 'time');
    if (time?.kind !== 'time') {
      throw new Error('no time dimension');
    }
    const members = await e.app.inject({
      method: 'GET',
      url: `/api/dimensions/${time.id}/members`,
      headers: ADMIN_HEADERS,
    });
    expect(members.statusCode).toBe(200);
    const body = members.json() as { modelVersion: number; members: { ids: string[] } };
    expect(body.modelVersion).toBe(1);
    expect(body.members.ids).toEqual(time.members.ids);

    const tree = await call(e, 'POST', '/api/admin/imports', {
      type: 'members',
      fileName: 'members.csv',
      sizeBytes: 10,
    });
    expect(tree.status).toBe(400);
    expect(tree.body['message']).toMatch(/type must be one of/);
  });

  it('keeps the tree routes on a tree head and refuses main items files there', async () => {
    const e = await start(await memoryStores());
    const created = await call(e, 'POST', '/api/admin/dimensions', {
      code: 'CHANNEL',
      name: 'Channel',
      levels: ['Group', 'Channel'],
    });
    expect(created.status).toBe(201);
    const attribute = await call(
      e,
      'POST',
      `/api/admin/dimensions/${(created.body['data'] as { id: string }).id}/attributes`,
      {
        code: 'X',
        name: 'X',
      },
    );
    expect(attribute.status).toBe(409);
    expect(attribute.body.error?.code).toBe('model_not_converted');
    const job = await importFile(
      e,
      { type: 'items', fileName: 'channel_items.csv', dimensionCode: 'CHANNEL' },
      'code,name\nC1,One\n',
    );
    expect(job.status).toBe('failed');
    expect(job.report.issues[0]?.reason).toMatch(/tree format/);
    const missing = await call(e, 'POST', '/api/admin/imports', {
      type: 'items',
      fileName: 'x.csv',
      sizeBytes: 10,
    });
    expect(missing.status).toBe(400);
  });
});

describe('values and holds imports in the running API on a converted model (#249)', () => {
  it('imports both files through the import job and shows them on row paths', async () => {
    const f = historyFixture();
    const { document } = f;
    const forecastId = document.measures.find((measure) => measure.code === 'FORECAST')
      ?.id as string;
    document.worksheets = [
      {
        id: 'w-family',
        name: 'By family',
        rows: [f.family.attributeId, f.product.mainItem.attributeId].map((attributeId) => ({
          dimensionId: f.product.id,
          attributeId,
        })),
        measureIds: [forecastId],
        horizon: { startPeriodId: f.yearId, endPeriodId: f.yearId },
        defaultView: { rowDepth: 1, timeDepth: 1 },
        hideNonDimensionedMeasures: false,
      },
    ];
    const e = await start(await attributeStores(document));
    const time = document.dimensions.find((dimension) => dimension.kind === 'time');
    const location = standard(document).find((dimension) => dimension.code === 'LOCATION');
    if (time?.kind !== 'time' || location === undefined) {
      throw new Error('the fixture needs a time and a location dimension');
    }
    const weekIds = f.structure.weekIds.slice(0, 2);
    const weekCodes = weekIds.map((id) => time.members.codes[time.members.ids.indexOf(id)]);
    const [first, second] = f.turinItems as [string, string];
    const codeOf = (id: string): string =>
      f.product.mainItems.codes[f.product.mainItems.ids.indexOf(id)] as string;
    const scenario = document.scenarios[0]?.code as string;
    const site = location.mainItems.codes[0] as string;
    const file = (rows: readonly (readonly [string, string, string])[]): string =>
      [
        ['scenario_code', 'measure_code', 'PRODUCT', 'LOCATION', ...weekCodes].join(','),
        ...rows.map(([item, a, b]) => [scenario, 'FORECAST', codeOf(item), site, a, b].join(',')),
      ].join('\n') + '\n';

    const values = await importFile(
      e,
      { type: 'values', fileName: 'values.csv', cubeCode: document.cubes[0]?.code },
      file([
        [first, '7', '8'],
        [second, '2', '3'],
      ]),
    );
    expect(values.report.issues).toEqual([]);
    expect(values.status).toBe('succeeded');
    const holds = await importFile(
      e,
      { type: 'holds', fileName: 'holds.csv', cubeCode: document.cubes[0]?.code },
      file([[second, '', '1']]),
    );
    expect(holds.report.issues).toEqual([]);
    expect(holds.status).toBe('succeeded');

    const turin = { attributeId: f.family.attributeId, valueId: f.family.turin };
    const query = await call(e, 'POST', '/api/cells/query', {
      scenarioId: f.scenarioId,
      worksheetId: 'w-family',
      rows: [{ path: [turin] }, { path: [turin, f.mainItem(second)] }],
      measureIds: [forecastId],
      periodIds: weekIds,
    });
    expect(query.status).toBe(200);
    const result = query.body as unknown as AttributeCellQueryResult;
    expect(result.values).toEqual([[[9, 11]], [[2, 3]]]);
    // Bit 4: some leaf in scope is held, bit 8: every leaf is (FORECAST values are overrides).
    expect(result.cellFlags[0]?.[0]?.map((flags) => flags & 12)).toEqual([0, 4]);
    expect(result.cellFlags[1]?.[0]?.map((flags) => flags & 12)).toEqual([0, 12]);
  });
});

/** The converted demo model with UNITS holding 5 in every week of the cube's first intersection. */
async function demoWithValues(): Promise<{
  document: AttributeModelDocument;
  stores: Env['stores'];
  weeks: number;
}> {
  const document = convertToAttributes(buildDemoDocument()).document;
  const cube = document.cubes[0];
  const units = document.measures.find((measure) => measure.code === 'UNITS');
  if (cube === undefined || units === undefined) {
    throw new Error('the demo model has no cube');
  }
  const loaded = buildAttributeLoadedCube(document, cube.id);
  const column = Float64Array.from(loaded.values.get(units.id) as Float64Array);
  column.fill(5, 0, loaded.structure.weekCount);
  return {
    document,
    stores: await attributeStores(document, new Map([[cube.id, new Map([[units.id, column]])]])),
    weeks: loaded.structure.weekCount,
  };
}

function timeOf(document: AttributeModelDocument): TimeAttributeDimension {
  const time = document.dimensions.find(
    (dimension): dimension is TimeAttributeDimension => dimension.kind === 'time',
  );
  if (time === undefined) {
    throw new Error('no time dimension');
  }
  return time;
}

describe('cube, measure, worksheet, scenario and time admin on the attribute model (#253)', () => {
  it('changes cubes, intersections, measures and worksheets of the converted demo model', async () => {
    const { document, stores } = await demoWithValues();
    const e = await start(stores);
    const [product, location] = standard(document) as [
      StandardAttributeDimension,
      StandardAttributeDimension,
    ];
    const periods = timeOf(document).members.ids;

    const cube = await call(e, 'POST', '/api/admin/cubes', {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [product.id, location.id],
    });
    expect(cube).toMatchObject({ status: 201, body: { modelVersion: 2 } });
    const cubeId = (cube.body['data'] as { id: string }).id;
    expect((await e.stores.log.modelHead()).change).toMatchObject({
      user: ADMIN,
      entity: 'cube',
      entityId: cubeId,
      action: 'create',
    });

    const renamed = await call(e, 'PATCH', `/api/admin/cubes/${cubeId}`, { name: 'Price plan' });
    expect(renamed).toMatchObject({ status: 200, body: { data: { name: 'Price plan' } } });

    const generated = await call(e, 'POST', `/api/admin/cubes/${cubeId}/intersections:generate`, {
      selections: [product.mainItems.ids.slice(0, 2), location.mainItems.ids.slice(0, 2)],
    });
    expect(generated).toMatchObject({
      status: 200,
      body: { data: { combinations: 4, created: 4, alreadyExisting: 0 } },
    });
    const notAnItem = await call(e, 'POST', `/api/admin/cubes/${cubeId}/intersections:generate`, {
      selections: [location.mainItems.ids.slice(0, 1), location.mainItems.ids.slice(0, 1)],
    });
    expect(notAnItem.status).toBe(422);
    expect(notAnItem.body.error?.code).toBe('model_invalid');

    const measure = await call(e, 'POST', '/api/admin/measures', {
      code: 'LIST',
      name: 'List price',
      cubeId,
      aggregation: { default: 'average' },
      editable: true,
      numberFormat: {
        decimals: 2,
        thousandsSeparator: true,
        negativeStyle: 'minus',
        nullDisplay: '—',
      },
    });
    expect(measure.status).toBe(201);
    const measureId = (measure.body['data'] as { id: string }).id;
    const levels = await call(e, 'POST', '/api/admin/measures', {
      code: 'LEVELS',
      name: 'Levels',
      cubeId,
      aggregation: { default: 'sum' },
      editableLevels: { [product.id]: ['1'] },
      numberFormat: {
        decimals: 0,
        thousandsSeparator: true,
        negativeStyle: 'minus',
        nullDisplay: '—',
      },
    });
    expect(levels.status).toBe(400);
    const patched = await call(e, 'PATCH', `/api/admin/measures/${measureId}`, {
      name: 'List price (EUR)',
      validation: { min: 0 },
    });
    expect(patched).toMatchObject({
      status: 200,
      body: { data: { name: 'List price (EUR)', validation: { min: 0 } } },
    });

    const worksheet = await call(e, 'POST', '/api/admin/worksheets', {
      name: 'Prices by family',
      rows: [
        { dimensionId: product.id, attributeId: product.attributes[1]?.id },
        { dimensionId: location.id, attributeId: location.mainItem.attributeId },
      ],
      measureIds: [measureId],
      horizon: { startPeriodId: periods[0], endPeriodId: periods.at(-1) },
      defaultView: { rowDepth: 1, timeDepth: 2 },
    });
    expect(worksheet.status).toBe(201);
    const worksheetId = (worksheet.body['data'] as { id: string }).id;
    const reordered = await call(e, 'PATCH', `/api/admin/worksheets/${worksheetId}`, {
      rows: [
        { dimensionId: location.id, attributeId: location.mainItem.attributeId },
        { dimensionId: product.id, attributeId: product.attributes[1]?.id },
      ],
    });
    expect(reordered.status).toBe(200);
    expect((reordered.body['data'] as { rows: { dimensionId: string }[] }).rows[0]).toMatchObject({
      dimensionId: location.id,
    });
    const badRow = await call(e, 'PATCH', `/api/admin/worksheets/${worksheetId}`, {
      rows: [{ dimensionId: product.id, attributeId: location.attributes[0]?.id }],
    });
    expect(badRow.status).toBe(422);
    expect(badRow.body.error?.code).toBe('model_invalid');
    const treeShape = await call(e, 'POST', '/api/admin/worksheets', {
      name: 'Tree shape',
      rowDimensionIds: [product.id],
      measureIds: [measureId],
      horizon: { startPeriodId: periods[0], endPeriodId: periods.at(-1) },
      defaultView: { rowDepths: {}, timeDepth: 1 },
    });
    expect(treeShape.status).toBe(400);

    // D16: the measure a worksheet shows, and the cube that still has a measure.
    const shown = await call(e, 'DELETE', `/api/admin/measures/${measureId}`);
    expect(shown.status).toBe(409);
    expect(shown.body.error?.code).toBe('model_constraint');
    const withMeasure = await call(e, 'DELETE', `/api/admin/cubes/${cubeId}`);
    expect(withMeasure.status).toBe(409);
    expect(withMeasure.body.error?.code).toBe('model_constraint');

    expect((await call(e, 'DELETE', `/api/admin/worksheets/${worksheetId}`)).status).toBe(200);
    expect((await call(e, 'DELETE', `/api/admin/measures/${measureId}`)).status).toBe(200);
    // The cube has intersections but no values: its dimensions still cannot change (D16).
    const dimensions = await call(e, 'PATCH', `/api/admin/cubes/${cubeId}`, {
      dimensionIds: [product.id],
    });
    expect(dimensions.status).toBe(409);
    expect(dimensions.body.error?.code).toBe('model_constraint');
    expect((await call(e, 'DELETE', `/api/admin/cubes/${cubeId}`)).status).toBe(200);
    expect((await e.stores.log.modelHead()).change).toMatchObject({
      entity: 'cube',
      action: 'delete',
      user: ADMIN,
    });
  });

  it('answers each D16 rule on measures, cubes and the calendar with values', async () => {
    const { document, stores } = await demoWithValues();
    const e = await start(stores);
    const cube = document.cubes[0] as AttributeModelDocument['cubes'][number];
    const units = document.measures.find((measure) => measure.code === 'UNITS');
    const price = document.measures.find((measure) => measure.code === 'PRICE');

    const withValues = await call(e, 'DELETE', `/api/admin/measures/${units?.id ?? ''}`);
    expect(withValues.status).toBe(409);
    expect(withValues.body.error?.code).toBe('model_constraint');
    expect(JSON.stringify(withValues.body.error)).toMatch(/measure_values/);

    const removeDimension = await call(e, 'PATCH', `/api/admin/cubes/${cube.id}`, {
      dimensionIds: [cube.dimensionIds[0]],
    });
    expect(removeDimension.status).toBe(409);
    expect(removeDimension.body.error?.code).toBe('model_constraint');

    const other = await call(e, 'POST', '/api/admin/cubes', {
      code: 'OTHER',
      name: 'Other',
      dimensionIds: cube.dimensionIds,
    });
    const move = await call(e, 'PATCH', `/api/admin/measures/${units?.id ?? ''}`, {
      cubeId: (other.body['data'] as { id: string }).id,
    });
    expect(move.status).toBe(409);
    expect(move.body.error?.code).toBe('model_constraint');

    const calendar = await call(e, 'PUT', '/api/admin/time-configuration', {
      ...document.time,
      type: 'fiscal_445',
      fiscalYearStart: { month: 2, weekday: 1 },
    });
    expect(calendar.status).toBe(409);
    expect(calendar.body.error?.code).toBe('model_constraint');

    const shrink = await call(e, 'PUT', '/api/admin/time-configuration', {
      ...document.time,
      horizonEndYear: document.time.horizonEndYear - 1,
    });
    expect(shrink.status).toBe(409);

    const badWeight = await call(e, 'PATCH', `/api/admin/measures/${price?.id ?? ''}`, {
      aggregation: { default: 'weightedAverage', weightMeasureId: '999' },
    });
    expect(badWeight.status).toBe(422);
    expect(badWeight.body.error?.code).toBe('model_invalid');

    // A change D16 allows goes through: a measure without values can be deleted.
    const head = (await e.stores.log.modelHead()).version;
    const deleted = await call(e, 'DELETE', `/api/admin/measures/${price?.id ?? ''}`);
    expect(deleted).toMatchObject({ status: 200, body: { modelVersion: head + 1 } });
  });

  it('creates, renames and copies scenarios on attribute bases, and sets the time configuration', async () => {
    const { document, stores, weeks } = await demoWithValues();
    const e = await start(stores);
    const source = document.scenarios[0] as AttributeModelDocument['scenarios'][number];

    const created = await call(e, 'POST', '/api/admin/scenarios', {
      code: 'WORK',
      name: 'Working',
    });
    expect(created).toMatchObject({
      status: 201,
      body: { data: { code: 'WORK', isDefault: false, status: 'active' } },
    });
    const createdId = (created.body['data'] as { id: string }).id;
    const renamed = await call(e, 'PATCH', `/api/admin/scenarios/${createdId}`, {
      name: 'Working plan',
    });
    expect(renamed).toMatchObject({ status: 200, body: { data: { name: 'Working plan' } } });
    const archiveDefault = await call(e, 'PATCH', `/api/admin/scenarios/${source.id}`, {
      status: 'archived',
    });
    expect(archiveDefault.status).toBe(409);
    expect(archiveDefault.body.error?.code).toBe('model_constraint');

    const deleteDefault = await call(e, 'DELETE', `/api/admin/scenarios/${source.id}`);
    expect(deleteDefault.status).toBe(409);
    expect(deleteDefault.body.error?.code).toBe('model_constraint');
    const head = (await e.stores.log.modelHead()).version;
    const deleted = await call(e, 'DELETE', `/api/admin/scenarios/${createdId}`);
    expect(deleted).toMatchObject({ status: 200, body: { modelVersion: head + 1 } });
    expect((await e.stores.log.modelHead()).change).toMatchObject({
      entity: 'scenario',
      action: 'delete',
      user: ADMIN,
      summary: { code: 'WORK' },
    });
    const recreated = await call(e, 'POST', '/api/admin/scenarios', {
      code: 'WORK',
      name: 'Again',
    });
    expect(recreated.status).toBe(201);
    const recreatedId = (recreated.body['data'] as { id: string }).id;
    expect(recreatedId).not.toBe(createdId);

    const copied = await call(e, 'POST', `/api/admin/scenarios/${source.id}:copy`, {
      code: 'COPY',
      name: 'Copy of baseline',
    });
    expect(copied).toMatchObject({ status: 201, body: { data: { copiedValues: weeks } } });
    const copyId = (copied.body['data'] as { scenario: { id: string } }).scenario.id;
    expect((await e.stores.log.modelHead()).change).toMatchObject({
      entity: 'scenario',
      action: 'copy',
      user: ADMIN,
      summary: { sourceId: source.id, copiedValues: weeks },
    });

    // Both new scenarios are on the attribute model: the copy has the source's values.
    const services = createDocumentServices(e.stores);
    const cube = document.cubes[0] as AttributeModelDocument['cubes'][number];
    const units = document.measures.find((measure) => measure.code === 'UNITS')?.id as string;
    const valuesOf = (scenarioId: string): Promise<number> =>
      services.scenarios.read(scenarioId, (view) => {
        const column = attributeStateOf(view.state).cubes.get(cube.id)?.values.get(units);
        return Array.from(column ?? []).filter((value) => !Number.isNaN(value)).length;
      });
    expect(await valuesOf(copyId)).toBe(weeks);
    expect(await valuesOf(recreatedId)).toBe(0);

    // Time: extend the horizon (allowed with values, D16) and set the closed-through date.
    const extended = await call(e, 'PUT', '/api/admin/time-configuration', {
      ...document.time,
      horizonEndYear: document.time.horizonEndYear + 1,
      closedThrough: `${String(document.time.horizonStartYear)}-03-31`,
    });
    expect(extended.status).toBe(200);
    const result = extended.body['data'] as { addedMembers: number; statusChanges: number };
    expect(result.addedMembers).toBeGreaterThan(60);
    expect(result.statusChanges).toBeGreaterThan(0);
    expect((await e.stores.log.modelHead()).change).toMatchObject({
      entity: 'time_configuration',
      action: 'update',
    });
    // The values survive the rebase onto the longer calendar.
    expect(await valuesOf(source.id)).toBe(weeks);
    const members = await e.app.inject({
      method: 'GET',
      url: `/api/dimensions/${timeOf(document).id}/members`,
      headers: ADMIN_HEADERS,
    });
    expect((members.json() as { members: { ids: string[] } }).members.ids.length).toBe(
      timeOf(document).members.ids.length + result.addedMembers,
    );
  });

  it('keeps the tree behaviour of the same routes on a tree head', async () => {
    const tree = buildDemoDocument();
    const e = await start(await memoryStores(tree));
    const cube = await call(e, 'POST', '/api/admin/cubes', {
      code: 'PRICING',
      name: 'Pricing',
      dimensionIds: [tree.dimensions.find((dimension) => dimension.kind === 'standard')?.id],
    });
    expect(cube.status).toBe(201);
    const scenario = await call(e, 'POST', '/api/admin/scenarios', { code: 'WORK', name: 'Work' });
    expect(scenario.status).toBe(201);
    // A worksheet with row attributes is the attribute model's shape: the tree route refuses it.
    const rows = await call(e, 'POST', '/api/admin/worksheets', {
      name: 'Rows',
      rows: [{ dimensionId: '1', attributeId: '1' }],
      measureIds: ['1'],
      horizon: { startPeriodId: '1', endPeriodId: '1' },
      defaultView: { rowDepth: 1, timeDepth: 1 },
    });
    expect(rows.status).toBe(400);
    const level = await call(e, 'PATCH', `/api/admin/measures/${tree.measures[0]?.id ?? ''}`, {
      editableLevels: null,
    });
    expect(level.status).toBe(200);
  });
});
