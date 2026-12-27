import { baseCopyCounts, ScenarioCubesMachine, type ScenarioCubesState } from '../cube';
import type { BlobStore, LogStore } from '../event_log/log_store';
import { replicaCopier, type ScenarioCopier } from './scenario_copy';

/**
 * The copier of a scenario copy (design §15.4) over the scenario cubes: it builds the source at
 * its frozen version, writes it as a base (with its count section) under the copy's key, and
 * reports how many values and holds the copy carries. When the source's base is already at the
 * frozen version, the copy starts from that blob instead and nothing is written. Pass the machine of the replica so that the
 * model documents it has loaded are shared.
 */
export function cubesCopier(
  log: LogStore,
  blobs: BlobStore,
  machine: ScenarioCubesMachine = new ScenarioCubesMachine(),
): ScenarioCopier {
  return replicaCopier<ScenarioCubesState>(
    log,
    blobs,
    machine,
    (state) => {
      let copiedValues = 0;
      let copiedHolds = 0;
      for (const loaded of state.cubes.values()) {
        for (const column of loaded.values.values()) {
          for (const value of column) {
            if (!Number.isNaN(value)) {
              copiedValues += 1;
            }
          }
        }
        for (const cells of loaded.cube.heldCells().values()) {
          copiedHolds += cells.length;
        }
      }
      return { copiedValues, copiedHolds };
    },
    baseCopyCounts,
  );
}
