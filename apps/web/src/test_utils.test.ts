import { describe, expect, it } from 'vitest';
import { createFetch, json, replay } from './test_utils';

describe('replay', () => {
  it('hands out the same fixture Response any number of times', async () => {
    const fixture = json({ email: 'ada@example.test' });
    for (let index = 0; index < 500; index += 1) {
      const copy = await replay(fixture);
      expect(copy.status).toBe(200);
      expect(copy.headers.get('content-type')).toBe('application/json');
      expect(await copy.json()).toEqual({ email: 'ada@example.test' });
    }
  });

  it('keeps status and allows bodiless statuses', async () => {
    expect((await replay(json({ error: 'x' }, 409))).status).toBe(409);
    const empty = await replay(new Response(null, { status: 204 }));
    expect(empty.status).toBe(204);
    expect(await empty.text()).toBe('');
  });
});

describe('createFetch', () => {
  it('answers listed routes with fresh responses and rejects unlisted ones', async () => {
    const { fetchImpl, calls } = createFetch({ 'GET /api/me': json({ ok: true }) });
    expect(await (await fetchImpl('/api/me')).json()).toEqual({ ok: true });
    expect(await (await fetchImpl('/api/me')).json()).toEqual({ ok: true });
    await expect(fetchImpl('/api/other')).rejects.toThrow('unexpected request: GET /api/other');
    expect(calls.map((call) => call.key)).toEqual(['GET /api/me', 'GET /api/me', 'GET /api/other']);
  });
});
