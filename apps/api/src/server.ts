import { buildApp } from './app';
import { createLocalPool } from './db/local_database';
import { createSnapshotStore } from './snapshot';

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '127.0.0.1';

function resolvePort(raw: string | undefined): number {
  if (raw === undefined || raw === '') {
    return DEFAULT_PORT;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT "${raw}": expected an integer between 1 and 65535`);
  }
  return port;
}

const app = buildApp(
  { logger: true },
  { pool: createLocalPool(), snapshotStore: createSnapshotStore() },
);

try {
  await app.listen({
    port: resolvePort(process.env['PORT']),
    host: process.env['HOST'] ?? DEFAULT_HOST,
  });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
