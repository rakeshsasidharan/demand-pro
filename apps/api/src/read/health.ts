import type { HealthState } from '@demandpro/domain';
import type { LogStore } from '../event_log/log_store';

export interface HealthProbe {
  check(): Promise<HealthState>;
}

export interface ModelHeadHealthProbeOptions {
  /** False while the cube is still loading (#43). Defaults to always loaded. */
  isCubeLoaded?: () => boolean;
}

/**
 * `ok` once `MODEL/HEAD` answers; `resuming` only while the cube loads (design §12.2). There is
 * no database to wake up, so the probe never waits on one: a failing read is an error, not a
 * wake-up, and the route answers it as one.
 */
export function createModelHeadHealthProbe(
  log: Pick<LogStore, 'modelHead'>,
  options: ModelHeadHealthProbeOptions = {},
): HealthProbe {
  const isCubeLoaded = options.isCubeLoaded ?? (() => true);
  return {
    async check(): Promise<HealthState> {
      if (!isCubeLoaded()) {
        return 'resuming';
      }
      await log.modelHead();
      return 'ok';
    },
  };
}
