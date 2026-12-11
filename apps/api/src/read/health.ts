import type { HealthState } from '@demandpro/domain';
import type pg from 'pg';

export interface HealthProbe {
  check(): Promise<HealthState>;
}

export interface DatabaseHealthProbeOptions {
  /** How long to wait for the database before reporting it as resuming. */
  timeoutMs?: number;
  /** False while the cube is still loading (#43). Defaults to always loaded. */
  isCubeLoaded?: () => boolean;
}

export const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;

/**
 * `ok` once the database answers and the cube is loaded; `resuming` while Aurora wakes up or the
 * cube loads (tech spec §15.3). A connection error is treated as resuming, never as a failure,
 * because the SPA retries with backoff for up to 60 seconds.
 */
export function createDatabaseHealthProbe(
  pool: pg.Pool,
  options: DatabaseHealthProbeOptions = {},
): HealthProbe {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const isCubeLoaded = options.isCubeLoaded ?? (() => true);
  return {
    async check(): Promise<HealthState> {
      if (!isCubeLoaded()) {
        return 'resuming';
      }
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<'resuming'>((resolve) => {
        timer = setTimeout(() => resolve('resuming'), timeoutMs);
      });
      const query = pool.query('SELECT 1').then(
        (): HealthState => 'ok',
        (): HealthState => 'resuming',
      );
      try {
        return await Promise.race([query, timeout]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
