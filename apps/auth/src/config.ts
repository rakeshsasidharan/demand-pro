export type AuthMode = 'session' | 'dev';

export interface AuthConfig {
  mode: AuthMode;
  /** `https://<env-host>`; used for the redirect URI, redirects and the Origin check. */
  appOrigin: string;
}

export const DEV_USER = { email: 'dev@demandpro.local', role: 'admin' } as const;

/**
 * Reads the auth configuration. `AUTH_MODE=dev` is refused in production (tech spec §15.4),
 * and `APP_ORIGIN` must be a bare origin so it can be compared with the Origin header.
 */
export function loadAuthConfig(env: Readonly<Record<string, string | undefined>>): AuthConfig {
  const mode = env['AUTH_MODE'] ?? 'session';
  if (mode !== 'session' && mode !== 'dev') {
    throw new Error(`AUTH_MODE must be "session" or "dev", got "${mode}"`);
  }
  if (mode === 'dev' && env['NODE_ENV'] === 'production') {
    throw new Error('AUTH_MODE=dev is refused when NODE_ENV=production');
  }
  const origin = env['APP_ORIGIN'];
  if (origin === undefined || origin === '') throw new Error('APP_ORIGIN is required');
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`APP_ORIGIN is not a URL: "${origin}"`);
  }
  if (parsed.origin !== origin) {
    throw new Error(`APP_ORIGIN must be a bare origin such as "${parsed.origin}", got "${origin}"`);
  }
  if (mode === 'session' && parsed.protocol !== 'https:') {
    throw new Error('APP_ORIGIN must use https outside dev mode');
  }
  return { mode, appOrigin: origin };
}
