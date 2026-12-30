import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MemoryLogStore } from './event_log/memory_stores';
import { DynamoLogStore } from './event_log/dynamo_log_store';
import { LocalDiskBlobStore } from './event_log/local_disk_blob_store';
import { DEFAULT_LOCAL_TABLE, localStoresConfig, openLocalStores } from './local_stores';
import { findDynamoEndpoint } from './event_log/test_dynamo';

describe('localStoresConfig', () => {
  it('keeps the stores in memory without DEMANDPRO_DYNAMODB_URL', () => {
    expect(localStoresConfig({}, '/work')).toEqual({ kind: 'memory' });
    expect(localStoresConfig({ DEMANDPRO_DYNAMODB_URL: '' }, '/work')).toEqual({ kind: 'memory' });
  });

  it('uses DynamoDB Local with the default table and blob directory', () => {
    expect(
      localStoresConfig({ DEMANDPRO_DYNAMODB_URL: 'http://127.0.0.1:8001/' }, '/work'),
    ).toEqual({
      kind: 'dynamodb',
      endpoint: 'http://127.0.0.1:8001',
      tableName: DEFAULT_LOCAL_TABLE,
      blobDirectory: join('/work', '.local', 'blobs'),
    });
  });

  it('takes the table and blob directory from the environment', () => {
    expect(
      localStoresConfig(
        {
          DEMANDPRO_DYNAMODB_URL: 'http://localhost:8000',
          DEMANDPRO_LOG_TABLE: 'acceptance_42',
          DEMANDPRO_BLOB_DIR: '/tmp/blobs',
        },
        '/work',
      ),
    ).toEqual({
      kind: 'dynamodb',
      endpoint: 'http://localhost:8000',
      tableName: 'acceptance_42',
      blobDirectory: '/tmp/blobs',
    });
  });

  it('refuses a URL that is not one, or not http', () => {
    expect(() => localStoresConfig({ DEMANDPRO_DYNAMODB_URL: 'localhost' }, '/w')).toThrow(
      /is not a URL/,
    );
    expect(() => localStoresConfig({ DEMANDPRO_DYNAMODB_URL: 'ftp://h:1' }, '/w')).toThrow(
      /http or https/,
    );
  });

  it('refuses a table name DynamoDB would refuse', () => {
    for (const name of ['ab', 'has space', 'semi;colon']) {
      expect(() =>
        localStoresConfig(
          { DEMANDPRO_DYNAMODB_URL: 'http://127.0.0.1:8001', DEMANDPRO_LOG_TABLE: name },
          '/w',
        ),
      ).toThrow(/not a valid DynamoDB table name/);
    }
  });
});

describe('openLocalStores in memory', () => {
  it('starts an empty environment at model version 0', async () => {
    const { stores, close } = await openLocalStores({ kind: 'memory' });
    expect(stores.log).toBeInstanceOf(MemoryLogStore);
    expect(await stores.log.modelHead()).toEqual({ version: 0 });
    close();
  });
});

// DynamoDB Local from DEMANDPRO_TEST_DYNAMODB_URL or a container, as the store contract tests
// find it; skipped without Docker.
const endpoint = await findDynamoEndpoint();

describe.skipIf(endpoint === undefined)('openLocalStores on DynamoDB Local', () => {
  let directory: string;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'demandpro-local-stores-'));
  });

  afterAll(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('creates a missing table, starts at model version 0 and keeps blobs on disk', async () => {
    const tableName = `local_stores_${String(Date.now())}`;
    const { stores, close } = await openLocalStores({
      kind: 'dynamodb',
      endpoint: endpoint as string,
      tableName,
      blobDirectory: directory,
    });
    try {
      expect(stores.log).toBeInstanceOf(DynamoLogStore);
      expect(stores.blobs).toBeInstanceOf(LocalDiskBlobStore);
      expect(await stores.log.modelHead()).toEqual({ version: 0 });
      expect(await stores.blobs.putIfAbsent('model/a', new Uint8Array([1, 2]))).toBe(true);
      expect(await stores.blobs.get('model/a')).toEqual(new Uint8Array([1, 2]));
      // Opening the same table again finds it and leaves it as it was.
      const again = await openLocalStores({
        kind: 'dynamodb',
        endpoint: endpoint as string,
        tableName,
        blobDirectory: directory,
      });
      expect(await again.stores.log.modelHead()).toEqual({ version: 0 });
      again.close();
    } finally {
      close();
    }
  });
});
