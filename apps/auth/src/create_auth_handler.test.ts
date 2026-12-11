import { describe, expect, it, vi } from 'vitest';
import { createAuthHandlerFromEnv } from './create_auth_handler';

const logger = { info: vi.fn(), error: vi.fn() };
const request = { method: 'GET', path: '/auth/login', query: {}, headers: {}, cookies: {} };

describe('createAuthHandlerFromEnv', () => {
  it('serves the fixed dev user in AUTH_MODE=dev', async () => {
    const handler = createAuthHandlerFromEnv(
      { AUTH_MODE: 'dev', APP_ORIGIN: 'http://localhost:5173' },
      logger,
    );
    const response = await handler(request);
    expect(response.statusCode).toBe(302);
    expect(response.cookies.some((c) => c.startsWith('__Host-dp_session='))).toBe(true);
  });

  it('refuses dev mode in production', () => {
    expect(() =>
      createAuthHandlerFromEnv(
        { AUTH_MODE: 'dev', NODE_ENV: 'production', APP_ORIGIN: 'https://x.dev' },
        logger,
      ),
    ).toThrow(/refused/);
  });

  it.each(['GOOGLE_SECRET_ARN', 'SESSION_KEY_SECRET_ARN', 'ACCESS_PARAMETER_PATH'])(
    'requires %s in session mode',
    (missing) => {
      const env: Record<string, string> = {
        APP_ORIGIN: 'https://x.dev',
        GOOGLE_SECRET_ARN: 'arn:g',
        SESSION_KEY_SECRET_ARN: 'arn:s',
        ACCESS_PARAMETER_PATH: '/demandpro/dev/access',
      };
      delete env[missing];
      expect(() => createAuthHandlerFromEnv(env, logger)).toThrow(new RegExp(missing));
    },
  );
});
