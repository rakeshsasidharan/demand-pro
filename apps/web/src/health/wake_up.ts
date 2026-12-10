/** How long the app keeps waiting for the backend to wake up (tech spec §15.3). */
export const WAKE_UP_TIMEOUT_MS = 60_000;
export const WAKE_UP_FIRST_DELAY_MS = 1_000;
export const WAKE_UP_MAX_DELAY_MS = 8_000;

export type HealthStatus = 'ok' | 'resuming';

export interface WakeUpOptions {
  /** Asks the backend. `resuming` means "try again later"; other failures should throw. */
  check: (signal: AbortSignal) => Promise<HealthStatus>;
  signal: AbortSignal;
  /** Called after each check that found the backend still asleep. */
  onWaiting?: (elapsedMs: number) => void;
  /** Replaceable for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  firstDelayMs?: number;
  maxDelayMs?: number;
}

/** The backend did not answer `ok` within the time allowed. */
export class WakeUpTimeoutError extends Error {
  constructor(readonly elapsedMs: number) {
    super('DemandPro did not wake up in time.');
    this.name = 'WakeUpTimeoutError';
  }
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Waits for the backend to be ready: checks, and while it reports `resuming` checks again after
 * 1 s, 2 s, 4 s, 8 s, then every 8 s, until `timeoutMs` (60 s) have passed. Resolves when the
 * backend says `ok`; rejects with {@link WakeUpTimeoutError} on timeout, or with whatever the
 * check throws (a real error is not retried).
 */
export async function waitUntilAwake(options: WakeUpOptions): Promise<void> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? WAKE_UP_TIMEOUT_MS;
  const maxDelay = options.maxDelayMs ?? WAKE_UP_MAX_DELAY_MS;
  const started = now();
  let delay = options.firstDelayMs ?? WAKE_UP_FIRST_DELAY_MS;
  for (;;) {
    if ((await options.check(options.signal)) === 'ok') {
      return;
    }
    const elapsed = now() - started;
    options.onWaiting?.(elapsed);
    if (elapsed >= timeoutMs) {
      throw new WakeUpTimeoutError(elapsed);
    }
    // Never sleep past the deadline, so the last check lands at the timeout.
    await sleep(Math.min(delay, Math.max(0, timeoutMs - elapsed)), options.signal);
    delay = Math.min(delay * 2, maxDelay);
  }
}
