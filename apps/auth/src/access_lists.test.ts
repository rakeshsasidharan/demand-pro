import { describe, expect, it, vi } from 'vitest';
import {
  AccessListCache,
  EnvAccessListSource,
  normalizeEmails,
  type AccessListSource,
  type RawAccessLists,
} from './access_lists';

function sourceOf(...results: (RawAccessLists | Error)[]): AccessListSource & { reads: number } {
  const source = {
    reads: 0,
    read: () => {
      const result = results[Math.min(source.reads, results.length - 1)] as RawAccessLists | Error;
      source.reads++;
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
  return source;
}

const logger = () => ({ info: vi.fn(), error: vi.fn() });

describe('normalizeEmails', () => {
  it('trims, lower-cases and drops placeholders and blanks', () => {
    expect([...normalizeEmails([' Ann@Example.com ', 'UNSET', '', 'bob@x.io'])]).toEqual([
      'ann@example.com',
      'bob@x.io',
    ]);
  });
});

describe('AccessListCache', () => {
  it('matches case-insensitively and gives admins the admin role', async () => {
    const cache = new AccessListCache(
      sourceOf({ allowed: ['Planner@Example.com'], admins: [' ADMIN@example.com '] }),
    );
    expect(await cache.roleFor('planner@example.COM')).toBe('planner');
    expect(await cache.roleFor('Admin@Example.com')).toBe('admin');
    expect(await cache.roleFor('stranger@example.com')).toBeUndefined();
  });

  it('treats an admin who is also on the allowed list as admin', async () => {
    const cache = new AccessListCache(sourceOf({ allowed: ['a@x.io'], admins: ['a@x.io'] }));
    expect(await cache.roleFor('a@x.io')).toBe('admin');
  });

  it('caches a read for one minute', async () => {
    let now = 0;
    const source = sourceOf({ allowed: ['a@x.io'], admins: [] });
    const cache = new AccessListCache(source, { now: () => now });
    await cache.roleFor('a@x.io');
    now = 59_999;
    await cache.roleFor('a@x.io');
    expect(source.reads).toBe(1);
    now = 60_000;
    await cache.roleFor('a@x.io');
    expect(source.reads).toBe(2);
  });

  it('picks up a removal after the cache expires', async () => {
    let now = 0;
    const cache = new AccessListCache(
      sourceOf({ allowed: ['a@x.io'], admins: [] }, { allowed: [], admins: ['boss@x.io'] }),
      { now: () => now },
    );
    expect(await cache.roleFor('a@x.io')).toBe('planner');
    now = 61_000;
    expect(await cache.roleFor('a@x.io')).toBeUndefined();
  });

  it('shares one read between concurrent callers', async () => {
    const source = sourceOf({ allowed: ['a@x.io'], admins: [] });
    const cache = new AccessListCache(source);
    await Promise.all([cache.roleFor('a@x.io'), cache.roleFor('a@x.io'), cache.roleFor('b@x.io')]);
    expect(source.reads).toBe(1);
  });

  it('denies everyone when both lists are empty, and logs an alarm', async () => {
    const log = logger();
    const cache = new AccessListCache(sourceOf({ allowed: ['UNSET'], admins: ['UNSET'] }), {
      logger: log,
    });
    expect(await cache.roleFor('a@x.io')).toBeUndefined();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('empty'), { alarm: true });
  });

  it('denies everyone when the lists cannot be read', async () => {
    const log = logger();
    const cache = new AccessListCache(sourceOf(new Error('AccessDenied')), { logger: log });
    expect(await cache.roleFor('a@x.io')).toBeUndefined();
    expect(log.error).toHaveBeenCalledWith(expect.any(String), {
      alarm: true,
      reason: 'AccessDenied',
    });
  });

  it('retries after a failed first read', async () => {
    const cache = new AccessListCache(
      sourceOf(new Error('boom'), { allowed: ['a@x.io'], admins: [] }),
    );
    expect(await cache.roleFor('a@x.io')).toBeUndefined();
    expect(await cache.roleFor('a@x.io')).toBe('planner');
  });

  it('keeps the last good list when a refresh fails, and logs an alarm', async () => {
    let now = 0;
    const log = logger();
    const source = sourceOf({ allowed: ['a@x.io'], admins: [] }, new Error('throttled'));
    const cache = new AccessListCache(source, { now: () => now, logger: log });
    expect(await cache.roleFor('a@x.io')).toBe('planner');
    now = 120_000;
    expect(await cache.roleFor('a@x.io')).toBe('planner');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('last good'), {
      alarm: true,
      reason: 'throttled',
    });
    // The failed refresh is not retried on every request.
    await cache.roleFor('a@x.io');
    expect(source.reads).toBe(2);
  });
});

describe('EnvAccessListSource', () => {
  it('reads comma-separated ALLOWED_EMAILS and ADMIN_EMAILS', async () => {
    const source = new EnvAccessListSource({
      ALLOWED_EMAILS: 'a@x.io, b@x.io',
      ADMIN_EMAILS: 'c@x.io',
    });
    expect(await source.read()).toEqual({ allowed: ['a@x.io', ' b@x.io'], admins: ['c@x.io'] });
  });

  it('is empty when the variables are unset', async () => {
    const cache = new AccessListCache(new EnvAccessListSource({}));
    expect(await cache.roleFor('a@x.io')).toBeUndefined();
  });
});
