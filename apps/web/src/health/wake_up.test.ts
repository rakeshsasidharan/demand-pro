import { describe, expect, it, vi } from 'vitest';
import {
  WAKE_UP_TIMEOUT_MS,
  WakeUpTimeoutError,
  waitUntilAwake,
  type HealthStatus,
} from './wake_up';

/** A clock the fake sleep advances, so a 60 s wait takes no time. */
function clock() {
  let time = 0;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

const signal = () => new AbortController().signal;

describe('waitUntilAwake', () => {
  it('returns at once when the backend is healthy', async () => {
    const check = vi.fn<() => Promise<HealthStatus>>().mockResolvedValue('ok');
    const { now, sleep, sleeps } = clock();
    await waitUntilAwake({ check, signal: signal(), now, sleep });
    expect(check).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('backs off exponentially up to 8 s while the backend resumes', async () => {
    const answers: HealthStatus[] = [
      'resuming',
      'resuming',
      'resuming',
      'resuming',
      'resuming',
      'ok',
    ];
    const check = vi.fn(async () => answers.shift() ?? 'ok');
    const { now, sleep, sleeps } = clock();
    const waiting: number[] = [];
    await waitUntilAwake({
      check,
      signal: signal(),
      now,
      sleep,
      onWaiting: (ms) => waiting.push(ms),
    });
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 8000]);
    expect(waiting).toEqual([0, 1000, 3000, 7000, 15000]);
  });

  it('gives up after 60 s with a timeout error, and the last check lands on the deadline', async () => {
    const check = vi.fn(async (): Promise<HealthStatus> => 'resuming');
    const { now, sleep, sleeps } = clock();
    const error = await waitUntilAwake({ check, signal: signal(), now, sleep }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WakeUpTimeoutError);
    expect((error as WakeUpTimeoutError).elapsedMs).toBeGreaterThanOrEqual(WAKE_UP_TIMEOUT_MS);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(WAKE_UP_TIMEOUT_MS);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(8000);
  });

  it('does not retry a real error', async () => {
    const check = vi.fn(async (): Promise<HealthStatus> => {
      throw new Error('forbidden');
    });
    const { now, sleep } = clock();
    await expect(waitUntilAwake({ check, signal: signal(), now, sleep })).rejects.toThrow(
      'forbidden',
    );
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('stops sleeping when aborted', async () => {
    const controller = new AbortController();
    const check = vi.fn(async (): Promise<HealthStatus> => 'resuming');
    const promise = waitUntilAwake({ check, signal: controller.signal });
    await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    controller.abort(new Error('unmounted'));
    await expect(promise).rejects.toThrow('unmounted');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('honours custom timing', async () => {
    const check = vi.fn(async (): Promise<HealthStatus> => 'resuming');
    const { now, sleep, sleeps } = clock();
    await expect(
      waitUntilAwake({
        check,
        signal: signal(),
        now,
        sleep,
        timeoutMs: 100,
        firstDelayMs: 10,
        maxDelayMs: 30,
      }),
    ).rejects.toBeInstanceOf(WakeUpTimeoutError);
    expect(sleeps).toEqual([10, 20, 30, 30, 10]);
  });
});
