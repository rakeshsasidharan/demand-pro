import { join } from 'node:path';
import { buildApp } from './app';
import { createLocalPool } from './db/local_database';
import { ImportService } from './import';
import { ImportJobRepository } from './import_jobs/import_job_repository';
import { ImportRunner } from './import_jobs/import_runner';
import { LocalDiskObjectStore } from './import_jobs/object_store';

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

// Local mode: no sign-in exists, so every caller is the local admin. The server listens on
// 127.0.0.1 by default; never expose it elsewhere.
const app = buildApp(
  { logger: true },
  {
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

try {
  await app.listen({
    port: resolvePort(process.env['PORT']),
    host: process.env['HOST'] ?? DEFAULT_HOST,
  });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
