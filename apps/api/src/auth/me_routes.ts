import { SessionUserSchema } from '@demandpro/domain';
import type { FastifyPluginAsync } from 'fastify';

/**
 * `GET /api/me` (tech spec §8.1): the signed-in user and role. The session cookie is `HttpOnly`,
 * so the SPA cannot read the role itself and asks here, to hide the Admin area from planners.
 * With no valid session the answer is `401` (from the session check; the SPA then calls
 * `POST /auth/refresh` and retries once). With `AUTH_MODE=dev` the session check supplies the
 * fixed dev user, and that mode is refused when `NODE_ENV=production`.
 */
export const meRoutes: FastifyPluginAsync = async (app) => {
  app.get('/api/me', async (request, reply) => {
    const user = request.user ?? request.sessionUser;
    if (user === undefined) {
      return reply
        .code(401)
        .send({ error: { code: 'unauthenticated', message: 'Sign in to continue' } });
    }
    reply.header('cache-control', 'no-store');
    return SessionUserSchema.parse({ email: user.email, role: user.role });
  });
};
