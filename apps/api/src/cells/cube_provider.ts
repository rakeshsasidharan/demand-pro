import type { CubeTarget } from '../cube';
import type { CubeEntry, Queryable } from '../snapshot';
import type { CellEdit, HoldChange } from '../cube';

/**
 * The cubes this instance holds, as the cell services use them. The snapshot `CubeRegistry`
 * (#43) implements it: loads from a snapshot or the database, and catches up before use.
 */
export interface CubeProvider {
  /** The cube, current as of the database state at the time of the call. */
  acquire(target: CubeTarget): Promise<CubeEntry>;
  /** The cube, caught up inside an edit transaction after its advisory lock was taken. */
  catchUpInTransaction(target: CubeTarget, client: Queryable): Promise<CubeEntry>;
  /**
   * Applies committed edits to the held cube and moves it to `toVersion`, but only when it is
   * still at `fromVersion`. Otherwise a reader already caught up from the database. `holds` are
   * the hold changes of the same commit (D23); the cube then counts as current for holds too.
   */
  applyCommitted(
    target: CubeTarget,
    edits: readonly CellEdit[],
    fromVersion: number,
    toVersion: number,
    holds?: readonly HoldChange[],
  ): Promise<void>;
}
