import { CSRF_HEADER, SESSION_COOKIE, signSessionToken } from '@demandpro/auth';
import type { FastifyInstance } from 'fastify';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { registerAuthorization } from './auth/authorization';
import { registerSessionAuth } from './auth/session_auth';
import type { DocumentStores } from './document_app';
import {
  decodeAnyDocument,
  isAttributeDocument,
  type AnyModelDocument,
} from './model_document/attribute_document';
import { convertToAttributeModel } from './model_document/convert_attributes_service';
import type { ModelDocument } from './model_document/document';
import { buildDemoDocument } from './model_document/test_support';
import { memoryStores } from './document_test_support';

/**
 * Tech spec §13 / #234: the conversion of a tree model (§4.6), end to end through the API.
 * The demo model is stored in the tree format (datagen fixtures are attribute-format since #240),
 * cells are edited through the tree endpoints, the model is converted, and the converted model answers the same questions on row
 * paths: every former category row (`legacyScopes`) and the edited leaves show the same numbers.
 */

const KEYS = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
})();
const ORIGIN = 'https://demandpro.example.dev';
const HEADERS = {
  cookie: `${SESSION_COOKIE}=${signSessionToken(KEYS.privatePem, { email: 'admin@example.test', role: 'admin' })}`,
  [CSRF_HEADER]: '1',
  origin: ORIGIN,
};

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function headDocument(stores: DocumentStores): Promise<AnyModelDocument> {
  const head = await stores.log.modelHead();
  const stored = (await stores.blobs.get(head.modelKey as string)) as Uint8Array;
  return decodeAnyDocument(head.modelKey as string, stored);
}

interface Json {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function call(
  method: 'GET' | 'POST' | 'PATCH',
  url: string,
  payload?: unknown,
): Promise<Json> {
  const response = await (app as FastifyInstance).inject({
    method,
    url,
    headers: HEADERS,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
  return { status: response.statusCode, body: response.json() as Record<string, unknown> };
}

/** The value at `[rowIndex][0][periodIndex]` of a cell query answer (one measure). */
function valueOf(body: Record<string, unknown>, rowIndex: number, periodIndex: number): unknown {
  const values = body['values'] as unknown[][][];
  return values[rowIndex]?.[0]?.[periodIndex];
}

describe('the conversion of a tree model, through the API (#234)', () => {
  it('answers every former category row and an edited leaf the same on row paths', async () => {
    // 120 products: two categories, ten per family, ten families to a category.
    const stores = await memoryStores(
      buildDemoDocument({ products: 120, locations: 10, years: 1 }),
    );
    const tree = (await headDocument(stores)) as ModelDocument;
    expect(isAttributeDocument(tree)).toBe(false);

    app = buildApp({}, { stores });
    registerSessionAuth(app, { mode: 'session', publicKeyPem: KEYS.publicPem, appOrigin: ORIGIN });
    registerAuthorization(app);
    await app.ready();

    const worksheet = tree.worksheets[0];
    const scenarioId = tree.scenarios[0]?.id as string;
    const forecastMeasure = tree.measures.find((m) => m.code === 'FORECAST');
    const forecast = forecastMeasure?.id as string;
    const cube = tree.cubes.find((c) => c.id === forecastMeasure?.cubeId);
    const [productId, locationId] = cube?.dimensionIds as [string, string];
    const product = tree.dimensions.find((d) => d.id === productId);
    const location = tree.dimensions.find((d) => d.id === locationId);
    const time = tree.dimensions.find((d) => d.kind === 'time');
    expect(product && location && time).toBeTruthy();
    const rootOf = (d: { members: { ids: string[]; parentIds: (string | null)[] } }) =>
      d.members.ids[d.members.parentIds.indexOf(null)] as string;
    const locationRoot = rootOf(location as never);

    // An open leaf period (an edit needs one) and the first year above it, for the roll-ups.
    const timeMembers = (time as NonNullable<typeof time>).members;
    const parents = new Set(timeMembers.parentIds);
    const openLeaf = timeMembers.ids.find(
      (id, index) => !parents.has(id) && timeMembers.statuses?.[index] === 'open',
    ) as string;
    const year = timeMembers.ids.find(
      (_id, index) => timeMembers.parentIds[index] === rootOf(time as never),
    ) as string;
    const periodIds = [year, openLeaf];

    const treeQuery = (members: Record<string, string>) =>
      call('POST', '/api/cells/query', {
        scenarioId,
        worksheetId: worksheet?.id,
        rows: [{ members }],
        slicers: {},
        measureIds: [forecast],
        periodIds,
      });

    // A tree edit on the leaf, before the conversion, with an override reason of its own.
    const reasonCode = 'CONVERSION_CHECK';
    const reason = await call('POST', '/api/admin/override-reasons', {
      code: reasonCode,
      name: 'Conversion check',
    });
    expect(reason.status).toBe(201);
    // One leaf in the first intersection and one in the last: the two categories.
    const columns = (cube as NonNullable<typeof cube>).intersections.members;
    const leaves = [0, (columns[0] as string[]).length - 1].map((index) => ({
      product: (columns[0] as string[])[index] as string,
      location: (columns[1] as string[])[index] as string,
    }));
    const leafMembersOf = (leaf: { product: string; location: string }) => ({
      [productId]: leaf.product,
      [locationId]: leaf.location,
    });
    for (const [index, leaf] of leaves.entries()) {
      const edited = await call('PATCH', '/api/cells', {
        scenarioId,
        worksheetId: worksheet?.id,
        edits: [
          {
            members: leafMembersOf(leaf),
            measureId: forecast,
            periodId: openLeaf,
            value: 7000 + index,
            expectedValue: null,
            reasonCode,
          },
        ],
      });
      expect(edited.status).toBe(200);
      expect((edited.body['applied'] as unknown[]).length).toBe(1);
    }

    // Every non-root product member above the leaves: its totals, across all locations.
    const categories = product?.members.ids.filter(
      (id, index) =>
        product.members.parentIds[index] !== null &&
        product.members.parentIds.includes(id) &&
        product.members.levelIds[index] === product.levels[0]?.id,
    ) as string[];
    expect(categories.length).toBe(2);
    const expected = new Map<string, unknown[]>();
    for (const category of categories) {
      const answer = await treeQuery({ [productId]: category, [locationId]: locationRoot });
      expect(answer.status).toBe(200);
      expect(valueOf(answer.body, 0, 1)).toBeGreaterThanOrEqual(7000);
      expected.set(category, [valueOf(answer.body, 0, 0), valueOf(answer.body, 0, 1)]);
    }
    // The conversion.
    const result = await convertToAttributeModel('admin@example.test', stores);
    expect(result.status).toBe('converted');
    const converted = await headDocument(stores);
    expect(isAttributeDocument(converted)).toBe(true);
    if (!isAttributeDocument(converted)) {
      return;
    }
    const newWorksheet = converted.worksheets[0];
    expect(newWorksheet?.name).toBe(worksheet?.name);

    const pathQuery = (path: unknown[]) =>
      call('POST', '/api/cells/query', {
        scenarioId,
        worksheetId: newWorksheet?.id,
        rows: [{ path }],
        measureIds: [forecast],
        periodIds,
      });

    // Each former category is the row path its legacy scope names: the same totals.
    for (const category of categories) {
      const scope = converted.legacyScopes.find((s) => s.memberId === category);
      expect(scope, `legacy scope of member ${category}`).toBeDefined();
      const answer = await pathQuery(scope?.path as unknown[]);
      expect(answer.status).toBe(200);
      expect([valueOf(answer.body, 0, 0), valueOf(answer.body, 0, 1)]).toEqual(
        expected.get(category),
      );
    }

    // The edited leaf is a main item of the converted Product and Location dimensions.
    const standard = (id: string) => {
      const dimension = converted.dimensions.find((d) => d.id === id);
      if (dimension === undefined || dimension.kind !== 'standard') {
        throw new Error(`dimension ${id} is not a standard dimension`);
      }
      return dimension;
    };
    for (const [index, leaf] of leaves.entries()) {
      const answer = await pathQuery([
        { attributeId: standard(productId).mainItem.attributeId, valueId: leaf.product },
        { attributeId: standard(locationId).mainItem.attributeId, valueId: leaf.location },
      ]);
      expect(answer.status).toBe(200);
      expect(valueOf(answer.body, 0, 1)).toBe(7000 + index);
    }
  }, 120_000);
});
