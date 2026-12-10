import { createAuthHandlerFromEnv } from '@demandpro/auth/handler';
import { buildApp } from './app';
import { registerAuthorization } from './auth/authorization';
import { registerAuthRoutes } from './auth/auth_routes';
import { loadSessionAuthOptions, registerSessionAuth } from './auth/session_auth';
import { createLocalPool } from './db/local_database';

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

const app = buildApp({ logger: true }, { pool: createLocalPool() });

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
