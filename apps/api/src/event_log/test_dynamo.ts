import { randomBytes } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { createLogTable } from './dynamo_log_store';

/** Pinned so local runs and CI test the same emulator. */
export const DYNAMODB_LOCAL_IMAGE = 'amazon/dynamodb-local:3.1.0';

export interface TestTable {
  readonly client: DynamoDBClient;
  readonly tableName: string;
  /** Closes the client. A container started for the tests is shared by the test process. */
  stop(): Promise<void>;
}

interface Server {
  readonly endpoint: string;
}

/**
 * Finds DynamoDB Local for integration tests, as `test_database.ts` finds PostgreSQL:
 * DEMANDPRO_TEST_DYNAMODB_URL wins (CI and `docker compose up dynamodb`, for example
 * http://127.0.0.1:8001); otherwise a container is started with Testcontainers. Returns
 * undefined when neither is available, so the tests skip instead of failing on a laptop
 * without Docker. Nothing here reaches AWS.
 */
async function findServer(): Promise<Server | undefined> {
  const configured = process.env['DEMANDPRO_TEST_DYNAMODB_URL'];
  if (configured !== undefined && configured !== '') {
    return { endpoint: configured };
  }
  try {
    const { GenericContainer, Wait } = await import('testcontainers');
    const container = await new GenericContainer(DYNAMODB_LOCAL_IMAGE)
      .withCommand(['-jar', 'DynamoDBLocal.jar', '-inMemory', '-sharedDb'])
      .withExposedPorts(8000)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();
    // Testcontainers' reaper removes the container when the test process exits.
    return { endpoint: `http://${container.getHost()}:${String(container.getMappedPort(8000))}` };
  } catch {
    return undefined;
  }
}

/** One DynamoDB Local per test process: each table is unique, so files can share it. */
let shared: Promise<Server | undefined> | undefined;

/** The endpoint of the shared DynamoDB Local, or undefined when there is none (no Docker). */
export async function findDynamoEndpoint(): Promise<string | undefined> {
  shared ??= findServer();
  return (await shared)?.endpoint;
}

/** Creates a log table of its own on DynamoDB Local, so test files never share items. */
export async function createTestTable(): Promise<TestTable | undefined> {
  shared ??= findServer();
  const server = await shared;
  if (server === undefined) {
    return undefined;
  }
  const client = new DynamoDBClient({
    endpoint: server.endpoint,
    region: 'us-west-2',
    // DynamoDB Local accepts any credentials; fixed ones keep the SDK from looking for real ones.
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const tableName = `log_test_${randomBytes(6).toString('hex')}`;
  await createLogTable(client, tableName);
  return {
    client,
    tableName,
    stop() {
      client.destroy();
      return Promise.resolve();
    },
  };
}
