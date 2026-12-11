import { describe, expect, it } from 'vitest';
import { loadAuthConfig } from './config';

describe('loadAuthConfig', () => {
  it('defaults to session mode and needs an https origin', () => {
    expect(loadAuthConfig({ APP_ORIGIN: 'https://demandpro.rpillai.dev' })).toEqual({
      mode: 'session',
      appOrigin: 'https://demandpro.rpillai.dev',
    });
    expect(() => loadAuthConfig({ APP_ORIGIN: 'http://demandpro.rpillai.dev' })).toThrow(/https/);
  });

  it('allows dev mode over http outside production', () => {
    expect(loadAuthConfig({ AUTH_MODE: 'dev', APP_ORIGIN: 'http://localhost:5173' }).mode).toBe(
      'dev',
    );
  });

  it('refuses dev mode in production', () => {
    expect(() =>
      loadAuthConfig({ AUTH_MODE: 'dev', NODE_ENV: 'production', APP_ORIGIN: 'https://x.dev' }),
    ).toThrow(/refused/);
  });

  it('rejects unknown modes and missing or non-origin APP_ORIGIN', () => {
    expect(() => loadAuthConfig({ AUTH_MODE: 'basic', APP_ORIGIN: 'https://x.dev' })).toThrow(
      /AUTH_MODE/,
    );
    expect(() => loadAuthConfig({})).toThrow(/APP_ORIGIN is required/);
    expect(() => loadAuthConfig({ APP_ORIGIN: 'not a url' })).toThrow(/not a URL/);
    expect(() => loadAuthConfig({ APP_ORIGIN: 'https://x.dev/path' })).toThrow(/bare origin/);
    expect(() => loadAuthConfig({ APP_ORIGIN: 'https://x.dev/' })).toThrow(/bare origin/);
  });
});
