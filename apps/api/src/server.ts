import { createAuthHandlerFromEnv } from '@demandpro/auth/handler';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { buildApp } from './app';
import { registerAuthorization, requireAdmin } from './auth/authorization';
import { registerAuthRoutes } from './auth/auth_routes';
import { loadSessionAuthOptions, registerSessionAuth } from './auth/session_auth';
import { LocalDiskObjectStore } from './import_jobs/object_store';
import { ImportJobRunner } from './import_pipeline/import_job_runner';
import { ImportPipeline } from './import_pipeline/import_pipeline';
import { createDocumentServices } from './document_app';
import { LocalAuditProjection } from './local_projection';
import { localStoresConfig, openLocalStores } from './local_stores';
import { seedDemoModel } from './seed/seed_model';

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

// Local development keeps the stores in memory and seeds the demo model at start (design §19.2),
// so there is nothing to install: `pnpm dev` and the data is there. It is gone when the server
// stops. With DEMANDPRO_DYNAMODB_URL the stores are DynamoDB Local and a blob directory instead
// (`local_stores.ts`), as the end-to-end acceptance suite runs them. DEMANDPRO_SEED_DIR points at
// another datagen fixture; DEMANDPRO_SEED=off starts empty. The seed does nothing when the
// environment already has a model.
const importsDirectory = process.env['IMPORTS_DIR'] ?? join(process.cwd(), '.local', 'imports');
const storesConfig = localStoresConfig(process.env, process.cwd());
const { stores } = await openLocalStores(storesConfig);
if (storesConfig.kind === 'dynamodb') {
  console.log(
    `Stores: DynamoDB Local ${storesConfig.endpoint}, table ${storesConfig.tableName}, blobs in ${storesConfig.blobDirectory}.`,
  );
}
const importStore = new LocalDiskObjectStore(importsDirectory, (key) => {
  // keys look like imports/<jobId>/<file>.csv; the local endpoint is addressed by job id.
  const jobId = key.split('/')[1] ?? '';
  return `/api/admin/imports/${jobId}/upload`;
});

if (process.env['DEMANDPRO_SEED'] !== 'off') {
  const summary = await seedDemoModel(stores, {
    directory:
      process.env['DEMANDPRO_SEED_DIR'] ??
      fileURLToPath(new URL('../../../tools/datagen/fixtures/small/', import.meta.url)),
  });
  console.log(
    summary.seeded
      ? `Seeded the demo model: ${summary.scenarios} scenarios, ${summary.intersections} intersections, ${summary.values} values.`
      : 'The environment already has a model; the seed did nothing.',
  );
}

const services = createDocumentServices(stores);
// Local mode: imports need an admin session (#19), which the dev sign-in below provides.
const app = buildApp(
  { logger: true },
  {
    stores,
    imports: {
      store: importStore,
      authorize: requireAdmin,
      resolveUser: (request) => request.user?.email ?? request.sessionUser?.email ?? null,
      local: {
        store: importStore,
        runner: new ImportJobRunner({
          jobs: stores.jobs,
          pipeline: new ImportPipeline({
            models: services.models,
            scenarios: services.scenarios,
            machine: services.machine,
            documents: services.attributeModels.documents,
            attributeModel: services.attributeModels,
          }),
          attributeModel: services.attributeModels,
          store: importStore,
          log: (message, details) => app.log.error(details, message),
        }),
      },
    },
  },
);

// There is no table stream here to feed the audit projection of design §5.6, so the server
// projects the edits it commits itself: the history of a cell answers as it does in AWS.
const projection = new LocalAuditProjection({
  log: stores.log,
  blobs: stores.blobs,
  audit: stores.audit,
  documents: services.attributeModels.documents,
  onError: (error) => app.log.error(error, 'the local audit projection failed'),
});
await projection.start();
app.addHook('onClose', () => projection.stop());

// Local development signs in a fixed dev user (AUTH_MODE=dev, refused in production). The same
// auth handler the Lambda runs serves /auth/*, and Vite proxies /api and /auth here.
const authEnv = {
  AUTH_MODE: 'dev',
  APP_ORIGIN: 'http://localhost:5173',
  ...process.env,
};
const sessionAuth = loadSessionAuthOptions(authEnv);
if (sessionAuth !== undefined) {
  registerSessionAuth(app, sessionAuth);
  registerAuthorization(app);
}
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
