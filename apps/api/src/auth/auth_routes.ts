import { parseCookieHeader } from '@demandpro/auth';
import type { AuthRequest, AuthResponse } from '@demandpro/auth/handler';
import type { FastifyInstance } from 'fastify';

type AuthHandler = (request: AuthRequest) => Promise<AuthResponse>;

/**
 * Serves `/auth/*` from the local HTTP server by running the same handler as the auth
 * Lambda (tech spec §15.12). Vite proxies `/auth` here during `pnpm dev`.
 */
export function registerAuthRoutes(app: FastifyInstance, handler: AuthHandler): void {
  app.route({
    method: ['GET', 'POST'],
    url: '/auth/*',
    handler: async (request, reply) => {
      const headers: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        headers[name] = Array.isArray(value) ? value[0] : value;
      }
      const query: Record<string, string | undefined> = {};
      for (const [name, value] of Object.entries(request.query as Record<string, unknown>)) {
        if (typeof value === 'string') query[name] = value;
      }
      const response = await handler({
        method: request.method,
        path: request.url.split('?')[0] ?? '',
        query,
        headers,
        cookies: parseCookieHeader(headers['cookie']),
      });
      reply.code(response.statusCode).headers(response.headers);
      if (response.cookies.length > 0) reply.header('set-cookie', response.cookies);
      return reply.send(response.body);
    },
  });
}
