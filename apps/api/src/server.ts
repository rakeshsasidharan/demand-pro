import { createAuthHandlerFromEnv } from '@demandpro/auth/handler';
import { join } from 'node:path';
import { buildApp } from './app';
import { registerAuthRoutes } from './auth/auth_routes';
import { loadSessionAuthOptions, registerSessionAuth } from './auth/session_auth';
import { createLocalPool } from './db/local_database';
import { ImportService } from './import';
import { ImportJobRepository } from './import_jobs/import_job_repository';
import { ImportRunner } from './import_jobs/import_runner';
import { LocalDiskObjectStore } from './import_jobs/object_store';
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

const importsDirectory = process.env['IMPORTS_DIR'] ?? join(process.cwd(), '.local', 'imports');
const pool = createLocalPool();
const jobs = new ImportJobRepository(pool);
const importStore = new LocalDiskObjectStore(importsDirectory, (key) => {
  // keys look like imports/<jobId>/<file>.csv; the local endpoint is addressed by job id.
  const jobId = key.split('/')[1] ?? '';
  return `/api/admin/imports/${jobId}/upload`;
});

// Local mode: the admin role check (#19) does not exist yet, so every caller may import, as
// the local admin. The server listens on 127.0.0.1 by default; never expose it elsewhere.
const app = buildApp(
  { logger: true },
  {
    pool,
    snapshotStore: createSnapshotStore(),
    imports: {
      jobs,
      store: importStore,
      authorize: () => undefined,
      resolveUser: () => 'local',
      local: {
        store: importStore,
        runner: new ImportRunner({
          service: new ImportService(pool),
          jobs,
          store: importStore,
          log: (message, details) => app.log.error(details, message),
        }),
      },
    },
  },
);

// Local development signs in a fixed dev user (AUTH_MODE=dev, refused in production). The same
// auth handler the Lambda runs serves /auth/*, and Vite proxies /api and /auth here.
const authEnv = {
  AUTH_MODE: 'dev',
  APP_ORIGIN: 'http://localhost:5173',
  ...process.env,
};
const sessionAuth = loadSessionAuthOptions(authEnv);
if (sessionAuth !== undefined) registerSessionAuth(app, sessionAuth);
registerAuthRoutes(app, createAuthHandlerFromEnv(authEnv));

try {
  await app.listen({
    port: resolvePort(process.env['PORT']),
    host: process.env['HOST'] ?? DEFAULT_HOST,
  });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
