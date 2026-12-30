import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SessionUser } from './session_auth';

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in user and role of a verified session; set by {@link registerAuthorization}. */
    user?: SessionUser;
  }
}

/** Every route under this prefix needs the `admin` role (tech spec D12, §8.1). */
export const ADMIN_PATH_PREFIX = '/api/admin';
/** Role checks cover the API only; `/auth/*` (served here locally) signs people in. */
const API_PATH_PREFIX = '/api/';
/** Routes that need no session: the liveness check used by smoke tests. */
const PUBLIC_PATHS: ReadonlySet<string> = new Set(['/api/health']);

export type AuthorizationDecision =
  | { readonly allowed: true; readonly user: SessionUser; readonly adminRoute: boolean }
  | {
      readonly allowed: false;
      readonly status: 401 | 403;
      readonly code: 'unauthenticated' | 'forbidden';
      readonly message: string;
      readonly reason: 'no_session' | 'not_admin';
      readonly adminRoute: boolean;
    };

/** The registered route pattern, or the path when the request matched no route. */
function routePath(request: FastifyRequest): string {
  const pattern = request.routeOptions?.url;
  return pattern ?? request.url.split('?')[0] ?? '';
}

/** True for `/api/admin` and everything below it, not for names that merely start with it. */
export function isAdminPath(path: string): boolean {
  const normalised = path.toLowerCase();
  return normalised === ADMIN_PATH_PREFIX || normalised.startsWith(`${ADMIN_PATH_PREFIX}/`);
}

/**
 * Decides whether a request may proceed: `/api/admin/*` needs the `admin` role, every other
 * API route (except the liveness check) any authenticated user (tech spec §15.4). Paths outside
 * `/api/` are left alone, the same scope the session hook verifies: locally they are the sign-in
 * routes, which must answer before anyone has a session.
 */
export function authorize(request: FastifyRequest): AuthorizationDecision | undefined {
  const path = routePath(request);
  const requestPath = request.url.split('?')[0] ?? '';
  const apiRoute =
    path.toLowerCase().startsWith(API_PATH_PREFIX) ||
    requestPath.toLowerCase().startsWith(API_PATH_PREFIX);
  if (!apiRoute || PUBLIC_PATHS.has(path)) {
    return undefined;
  }
  const adminRoute = isAdminPath(path) || isAdminPath(requestPath);
  const user = request.sessionUser;
  if (user === undefined) {
    return {
      allowed: false,
      status: 401,
      code: 'unauthenticated',
      message: 'Sign in to continue',
      reason: 'no_session',
      adminRoute,
    };
  }
  if (adminRoute && user.role !== 'admin') {
    return {
      allowed: false,
      status: 403,
      code: 'forbidden',
      message: 'Administrator access is required for this action',
      reason: 'not_admin',
      adminRoute,
    };
  }
  return { allowed: true, user, adminRoute };
}

/**
 * Applies the check to a request: exposes `request.user`, answers 401 or 403 when it fails, and
 * logs the decision. Admin decisions are logged at info level, the allowed requests of planners
 * at debug level so the log is not flooded.
 */
async function enforce(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const decision = authorize(request);
  if (decision === undefined) {
    return;
  }
  const where = { method: request.method, route: routePath(request) };
  if (decision.allowed) {
    request.user = { email: decision.user.email, role: decision.user.role };
    const fields = {
      decision: 'allow',
      user: decision.user.email,
      role: decision.user.role,
      ...where,
    };
    if (decision.adminRoute) {
      request.log.info(fields, 'authorized admin request');
    } else {
      request.log.debug(fields, 'authorized request');
    }
    return;
  }
  const fields = {
    decision: 'deny',
    reason: decision.reason,
    user: request.sessionUser?.email,
    role: request.sessionUser?.role,
    ...where,
  };
  request.log.warn(fields, decision.status === 401 ? 'unauthenticated' : 'forbidden');
  await reply.code(decision.status).send({
    error: { code: decision.code, message: decision.message },
  });
}

/**
 * Role-based access for the API (tech spec D12, §15.4). Reads the verified session that
 * `registerSessionAuth` put on the request, exposes it as `request.user { email, role }`, and
 * requires the `admin` role on every `/api/admin/*` route and any signed-in user elsewhere.
 * It runs in `preHandler`, after every `onRequest` hook, so the order of registration against
 * the session hook does not matter; a request without a verified session fails closed with 401.
 */
export function registerAuthorization(app: FastifyInstance): void {
  app.decorateRequest('user', undefined);
  app.addHook('preHandler', enforce);
}

/**
 * A guard for one plugin's routes (`preHandler`), for routes that must stay closed even in an app
 * where {@link registerAuthorization} was not registered: 401 without a session, 403 for a
 * planner.
 */
export async function requireAdmin(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = request.sessionUser;
  if (user === undefined) {
    await reply
      .code(401)
      .send({ error: { code: 'unauthenticated', message: 'Sign in to continue' } });
    return;
  }
  if (user.role !== 'admin') {
    request.log.warn(
      { decision: 'deny', reason: 'not_admin', user: user.email, role: user.role },
      'forbidden',
    );
    await reply.code(403).send({
      error: { code: 'forbidden', message: 'Administrator access is required for this action' },
    });
  }
}
