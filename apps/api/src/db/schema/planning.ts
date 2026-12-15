import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { intersection, measure } from './cubes';
import { member } from './model';

export const scenario = pgTable(
  'scenario',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    isDefault: boolean('is_default').notNull().default(false),
    status: text('status').notNull().default('active'),
  },
  (table) => [
    unique('scenario_code_key').on(table.code),
    unique('scenario_name_key').on(table.name),
    // At most one default scenario; the model service keeps one by moving the flag.
    uniqueIndex('scenario_single_default_idx')
      .on(table.isDefault)
      .where(sql`${table.isDefault}`),
    check('scenario_status_check', sql`${table.status} IN ('active', 'archived')`),
    check(
      'scenario_default_active_check',
      sql`NOT ${table.isDefault} OR ${table.status} = 'active'`,
    ),
  ],
);

export const worksheet = pgTable(
  'worksheet',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: text('name').notNull(),
    /** Dimension ids in nesting order (D10). */
    rowDimensionIds: bigint('row_dimension_ids', { mode: 'number' }).array().notNull(),
    slicerDimensionIds: bigint('slicer_dimension_ids', { mode: 'number' })
      .array()
      .notNull()
      .default(sql`'{}'::bigint[]`),
    /** Measures to show; may span cubes. */
    measureIds: bigint('measure_ids', { mode: 'number' })
      .array()
      .notNull()
      .default(sql`'{}'::bigint[]`),
    horizonStartPeriodId: bigint('horizon_start_period_id', { mode: 'number' })
      .notNull()
      .references(() => member.id),
    horizonEndPeriodId: bigint('horizon_end_period_id', { mode: 'number' })
      .notNull()
      .references(() => member.id),
    /** `{ rowDepths: Record<dimensionId, number>, timeDepth: number }`. */
    defaultView: jsonb('default_view').notNull(),
    hideNonDimensionedMeasures: boolean('hide_non_dimensioned_measures').notNull().default(false),
  },
  (table) => [
    unique('worksheet_name_key').on(table.name),
    check('worksheet_name_not_empty', sql`length(trim(${table.name})) > 0`),
    check('worksheet_row_dimensions_check', sql`cardinality(${table.rowDimensionIds}) >= 1`),
    check(
      'worksheet_slicers_disjoint_check',
      sql`NOT (${table.rowDimensionIds} && ${table.slicerDimensionIds})`,
    ),
    check('worksheet_default_view_object', sql`jsonb_typeof(${table.defaultView}) = 'object'`),
  ],
);

/** The only place values are stored: base cells, intersection x week x measure x scenario. */
export const planningValue = pgTable(
  'planning_value',
  {
    scenarioId: bigint('scenario_id', { mode: 'number' })
      .notNull()
      .references(() => scenario.id),
    measureId: bigint('measure_id', { mode: 'number' })
      .notNull()
      .references(() => measure.id),
    intersectionId: bigint('intersection_id', { mode: 'number' })
      .notNull()
      .references(() => intersection.id),
    /** A week member of the time dimension. */
    periodId: bigint('period_id', { mode: 'number' })
      .notNull()
      .references(() => member.id),
    /** Null means no data, which is different from zero. */
    value: numeric('value', { precision: 18, scale: 6 }),
    /** The scenario_version that last changed this row. */
    version: bigint('version', { mode: 'number' }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text('updated_by'),
  },
  (table) => [
    primaryKey({
      name: 'planning_value_pkey',
      columns: [table.scenarioId, table.measureId, table.intersectionId, table.periodId],
    }),
    // Cube catch-up reads the rows changed after a version (§15.2).
    index('planning_value_scenario_version_idx').on(table.scenarioId, table.version),
    // Deletes of an intersection, measure or period check their references.
    index('planning_value_intersection_idx').on(table.intersectionId),
    index('planning_value_period_idx').on(table.periodId),
    check('planning_value_version_check', sql`${table.version} >= 0`),
  ],
);

export const importJob = pgTable(
  'import_job',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: text('type').notNull(),
    s3Key: text('s3_key'),
    /** What the import needs besides the file, for example `{ "cubeCode": "DEMAND" }`. */
    params: jsonb('params'),
    status: text('status').notNull().default('pending'),
    report: jsonb('report'),
    createdBy: text('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (table) => [
    check('import_job_type_check', sql`${table.type} IN ('members', 'intersections', 'values')`),
    check(
      'import_job_status_check',
      sql`${table.status} IN ('pending', 'running', 'succeeded', 'failed')`,
    ),
    check(
      'import_job_params_object',
      sql`${table.params} IS NULL OR jsonb_typeof(${table.params}) = 'object'`,
    ),
    check(
      'import_job_report_object',
      sql`${table.report} IS NULL OR jsonb_typeof(${table.report}) = 'object'`,
    ),
    index('import_job_status_idx').on(table.status, table.createdAt),
  ],
);

/** The audit trail: one row per user edit, however many leaves it touches. */
export const editOperation = pgTable(
  'edit_operation',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    scenarioId: bigint('scenario_id', { mode: 'number' })
      .notNull()
      .references(() => scenario.id),
    measureId: bigint('measure_id', { mode: 'number' })
      .notNull()
      .references(() => measure.id),
    /** A member per dimension plus a period. */
    scope: jsonb('scope').notNull(),
    oldAggregate: numeric('old_aggregate', { precision: 18, scale: 6 }),
    newAggregate: numeric('new_aggregate', { precision: 18, scale: 6 }),
    method: text('method').notNull(),
    factor: numeric('factor'),
    leafCount: integer('leaf_count').notNull(),
    /** Leaves in scope that were held and therefore left alone (D23). */
    heldCount: integer('held_count').notNull().default(0),
    /** The `override_reason.code` given with the edit (D22). Not a foreign key: codes are stable. */
    reasonCode: text('reason_code'),
    note: text('note'),
    source: text('source').notNull(),
    user: text('user'),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('edit_operation_scenario_at_idx').on(table.scenarioId, table.at),
    index('edit_operation_measure_idx').on(table.measureId),
    index('edit_operation_scenario_measure_at_idx').on(table.scenarioId, table.measureId, table.at),
    check('edit_operation_held_count_check', sql`${table.heldCount} >= 0`),
    check(
      'edit_operation_note_length_check',
      sql`${table.note} IS NULL OR char_length(${table.note}) <= 500`,
    ),
    check('edit_operation_scope_object', sql`jsonb_typeof(${table.scope}) = 'object'`),
    check(
      'edit_operation_method_check',
      sql`${table.method} IN ('set', 'proportional', 'equal', 'clear', 'hold', 'release')`,
    ),
    check('edit_operation_source_check', sql`${table.source} IN ('ui', 'paste', 'import')`),
    check('edit_operation_leaf_count_check', sql`${table.leafCount} >= 0`),
  ],
);

/** Admin-managed reasons for overrides (D22). Deactivated, never deleted. */
export const overrideReason = pgTable(
  'override_reason',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    active: boolean('active').notNull().default(true),
    sortOrder: integer('sort_order').notNull().default(0),
  },
  (table) => [
    unique('override_reason_code_key').on(table.code),
    check('override_reason_code_not_empty', sql`length(trim(${table.code})) > 0`),
    check('override_reason_name_not_empty', sql`length(trim(${table.name})) > 0`),
  ],
);

/** A single row (id = 1), incremented on every model change. */
export const modelVersion = pgTable(
  'model_version',
  {
    id: smallint('id').primaryKey().default(1),
    version: bigint('version', { mode: 'number' }).notNull().default(0),
  },
  (table) => [
    check('model_version_single_row', sql`${table.id} = 1`),
    check('model_version_check', sql`${table.version} >= 0`),
  ],
);

/** Incremented on every committed value change; created with the scenario by a trigger. */
export const scenarioVersion = pgTable(
  'scenario_version',
  {
    scenarioId: bigint('scenario_id', { mode: 'number' })
      .primaryKey()
      .references(() => scenario.id, { onDelete: 'cascade' }),
    version: bigint('version', { mode: 'number' }).notNull().default(0),
    /**
     * The scenario version at which the holds last changed (D23). Holds have no versioned rows,
     * so an instance that sees a higher value than its own reloads the scenario's hold set.
     */
    holdsVersion: bigint('holds_version', { mode: 'number' }).notNull().default(0),
  },
  (table) => [
    check('scenario_version_check', sql`${table.version} >= 0`),
    check('scenario_holds_version_check', sql`${table.holdsVersion} >= 0`),
  ],
);

/**
 * Held leaf cells (D23): a held leaf keeps its value when an aggregate above it is spread. Only
 * leaves of editable measures. Copied with the scenario; removed with the objects they refer to.
 */
export const cellHold = pgTable(
  'cell_hold',
  {
    scenarioId: bigint('scenario_id', { mode: 'number' })
      .notNull()
      .references(() => scenario.id, { onDelete: 'cascade' }),
    measureId: bigint('measure_id', { mode: 'number' })
      .notNull()
      .references(() => measure.id, { onDelete: 'cascade' }),
    intersectionId: bigint('intersection_id', { mode: 'number' })
      .notNull()
      .references(() => intersection.id, { onDelete: 'cascade' }),
    /** A week member of the time dimension. */
    periodId: bigint('period_id', { mode: 'number' })
      .notNull()
      .references(() => member.id, { onDelete: 'cascade' }),
    heldBy: text('held_by'),
    heldAt: timestamp('held_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      name: 'cell_hold_pkey',
      columns: [table.scenarioId, table.measureId, table.intersectionId, table.periodId],
    }),
    // Deletes of an intersection, measure or period find their holds.
    index('cell_hold_intersection_idx').on(table.intersectionId),
    index('cell_hold_period_idx').on(table.periodId),
    index('cell_hold_measure_idx').on(table.measureId),
  ],
);

/**
 * The model change log (tech spec §4.5): one row per entity changed by a model administration
 * request, with the user and a summary of what changed. All rows of one request share its
 * `model_version`.
 */
export const modelChange = pgTable(
  'model_change',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** The model_version this change produced. */
    modelVersion: bigint('model_version', { mode: 'number' }).notNull(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    user: text('user'),
    /** For example `dimension`, `member`, `measure`. */
    entity: text('entity').notNull(),
    entityId: text('entity_id'),
    action: text('action').notNull(),
    /** What changed: `{ changes: { field: { from, to } } }` for updates, key facts otherwise. */
    summary: jsonb('summary').notNull(),
  },
  (table) => [
    index('model_change_version_idx').on(table.modelVersion),
    index('model_change_entity_idx').on(table.entity, table.entityId),
    check(
      'model_change_action_check',
      sql`${table.action} IN ('create', 'update', 'delete', 'copy', 'generate')`,
    ),
    check('model_change_summary_object', sql`jsonb_typeof(${table.summary}) = 'object'`),
  ],
);
