import { describe, expect, it } from 'vitest';
import { ApiError } from './api_error';
import { createQueryClient, shouldRetry } from './query_client';

describe('shouldRetry', () => {
  it('retries transient API failures twice and no more', () => {
    const transient = new ApiError(503, 'http_error', 'down');
    expect(shouldRetry(0, transient)).toBe(true);
    expect(shouldRetry(1, transient)).toBe(true);
    expect(shouldRetry(2, transient)).toBe(false);
  });

  it('does not retry client errors, session ends or unknown errors', () => {
    expect(shouldRetry(0, new ApiError(404, 'not_found', 'missing'))).toBe(false);
    expect(shouldRetry(0, new ApiError(401, 'unauthenticated', 'out'))).toBe(false);
    expect(shouldRetry(0, new Error('bug'))).toBe(false);
  });

  it('retries network errors and rate limits', () => {
    expect(shouldRetry(0, new ApiError(0, 'network_error', 'offline'))).toBe(true);
    expect(shouldRetry(0, new ApiError(429, 'http_error', 'slow down'))).toBe(true);
  });
});

describe('createQueryClient', () => {
  it('uses the retry policy and does not refetch on window focus', () => {
    const options = createQueryClient().getDefaultOptions().queries;
    expect(options?.retry).toBe(shouldRetry);
    expect(options?.refetchOnWindowFocus).toBe(false);
  });
});
