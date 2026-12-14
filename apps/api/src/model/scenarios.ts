import type { CopyScenario, CreateScenario, Scenario, UpdateScenario } from '@demandpro/domain';
import { ModelConstraintError, NotFoundError } from './errors';
import { diffFields, type MutationOutcome, type Tx } from './transaction';

export interface ScenarioView extends Scenario {
  code: string;
}

interface ScenarioRow {
  id: string;
  code: string;
  name: string;
  is_default: boolean;
  status: 'active' | 'archived';
}

function toScenario(row: ScenarioRow): ScenarioView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    isDefault: row.is_default,
    status: row.status,
  };
}

export async function loadScenario(tx: Tx, id: string): Promise<ScenarioView> {
  const result = await tx.query<ScenarioRow>(
    'SELECT id::text, code, name, is_default, status FROM scenario WHERE id = $1',
    [id],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new NotFoundError('Scenario', id);
  }
  return toScenario(row);
}

/** The first scenario becomes the default, so there is always one to show (D7). */
export async function createScenario(
  tx: Tx,
  input: CreateScenario,
): Promise<MutationOutcome<ScenarioView>> {
  const existing = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM scenario');
  const isDefault = (existing.rows[0]?.n ?? 0) === 0;
  const inserted = await tx.query<{ id: string }>(
    'INSERT INTO scenario (code, name, is_default) VALUES ($1, $2, $3) RETURNING id::text',
    [input.code, input.name, isDefault],
  );
  const id = inserted.rows[0]?.id ?? '';
  return {
    result: await loadScenario(tx, id),
    changes: [
      {
        entity: 'scenario',
        entityId: id,
        action: 'create',
        summary: { code: input.code, name: input.name, isDefault },
      },
    ],
  };
}

export async function updateScenario(
  tx: Tx,
  id: string,
  input: UpdateScenario,
): Promise<MutationOutcome<ScenarioView>> {
  const before = await loadScenario(tx, id);
  const status = input.status ?? before.status;
  const makeDefault = input.isDefault === true && !before.isDefault;

  if (status === 'archived' && (before.isDefault || makeDefault)) {
    throw new ModelConstraintError(
      before.isDefault
        ? `Scenario ${before.code} is the default scenario: make another scenario the default before archiving it`
        : 'An archived scenario cannot be the default',
      [
        {
          kind: 'default_scenario',
          id,
          code: before.code,
          count: 1,
          description: `scenario ${before.code} is the default`,
        },
      ],
    );
  }
  const next = {
    code: input.code ?? before.code,
    name: input.name ?? before.name,
    isDefault: before.isDefault || makeDefault,
    status,
  };
  const changes = diffFields(
    { code: before.code, name: before.name, isDefault: before.isDefault, status: before.status },
    next,
  );
  if (Object.keys(changes).length === 0) {
    return { result: before, changes: [] };
  }
  if (makeDefault) {
    // The unique index allows one default, so clear the flag before setting it.
    await tx.query('UPDATE scenario SET is_default = false WHERE is_default');
  }
  await tx.query(
    'UPDATE scenario SET code = $2, name = $3, is_default = $4, status = $5 WHERE id = $1',
    [id, next.code, next.name, next.isDefault, next.status],
  );
  return {
    result: await loadScenario(tx, id),
    changes: [{ entity: 'scenario', entityId: id, action: 'update', summary: { changes } }],
  };
}

export interface CopyScenarioResult {
  scenario: ScenarioView;
  copiedValues: number;
}

/**
 * Creates a scenario holding an exact copy of another scenario's base values and holds (D23). The
 * copy starts at version 1 (0 when there was nothing to copy), and every copied row carries that
 * version.
 */
export async function copyScenario(
  tx: Tx,
  sourceId: string,
  input: CopyScenario,
): Promise<MutationOutcome<CopyScenarioResult>> {
  const source = await loadScenario(tx, sourceId);
  const inserted = await tx.query<{ id: string }>(
    'INSERT INTO scenario (code, name, is_default) VALUES ($1, $2, false) RETURNING id::text',
    [input.code, input.name],
  );
  const id = inserted.rows[0]?.id ?? '';
  const copied = await tx.query<{ n: string }>(
    `WITH copied AS (
       INSERT INTO planning_value (scenario_id, measure_id, intersection_id, period_id, value,
                                   version, updated_at, updated_by)
       SELECT $2::bigint, measure_id, intersection_id, period_id, value, 1, updated_at, updated_by
         FROM planning_value WHERE scenario_id = $1
       RETURNING 1
     ) SELECT count(*)::text AS n FROM copied`,
    [sourceId, id],
  );
  const copiedValues = Number(copied.rows[0]?.n ?? '0');
  const copiedHolds = await tx.query<{ n: string }>(
    `WITH copied AS (
       INSERT INTO cell_hold (scenario_id, measure_id, intersection_id, period_id, held_by, held_at)
       SELECT $2::bigint, measure_id, intersection_id, period_id, held_by, held_at
         FROM cell_hold WHERE scenario_id = $1
       RETURNING 1
     ) SELECT count(*)::text AS n FROM copied`,
    [sourceId, id],
  );
  const heldCells = Number(copiedHolds.rows[0]?.n ?? '0');
  if (copiedValues > 0 || heldCells > 0) {
    await tx.query(
      'UPDATE scenario_version SET version = 1, holds_version = $2 WHERE scenario_id = $1',
      [id, heldCells > 0 ? 1 : 0],
    );
  }
  return {
    result: { scenario: await loadScenario(tx, id), copiedValues },
    changes: [
      {
        entity: 'scenario',
        entityId: id,
        action: 'copy',
        summary: {
          code: input.code,
          name: input.name,
          sourceId,
          sourceCode: source.code,
          copiedValues,
          copiedHolds: heldCells,
        },
      },
    ],
  };
}
