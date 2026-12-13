import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import { dimension } from './model';

export const cube = pgTable(
  'cube',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: text('name').notNull(),
    /** Stable code used by imports and fixtures. */
    code: text('code').notNull(),
  },
  (table) => [
    unique('cube_name_key').on(table.name),
    unique('cube_code_key').on(table.code),
    check('cube_name_not_empty', sql`length(trim(${table.name})) > 0`),
    check('cube_code_not_empty', sql`length(trim(${table.code})) > 0`),
  ],
);

/** The ordered, non-time dimensions of a cube; time is implicit (D14). */
export const cubeDimension = pgTable(
  'cube_dimension',
  {
    cubeId: bigint('cube_id', { mode: 'number' })
      .notNull()
      .references(() => cube.id, { onDelete: 'cascade' }),
    dimensionId: bigint('dimension_id', { mode: 'number' })
      .notNull()
      .references(() => dimension.id),
    /** 0-based position in the cube's dimension order. */
    position: smallint('position').notNull(),
  },
  (table) => [
    primaryKey({ name: 'cube_dimension_pkey', columns: [table.cubeId, table.dimensionId] }),
    unique('cube_dimension_position_key').on(table.cubeId, table.position),
    check('cube_dimension_position_check', sql`${table.position} >= 0`),
    index('cube_dimension_dimension_idx').on(table.dimensionId),
  ],
);

/**
 * One valid combination of leaf members, one per cube dimension, in cube order (D17).
 * Triggers (migration 0001) check that every member is a leaf of the right dimension.
 */
export const intersection = pgTable(
  'intersection',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    cubeId: bigint('cube_id', { mode: 'number' })
      .notNull()
      .references(() => cube.id),
    memberIds: bigint('member_ids', { mode: 'number' }).array().notNull(),
  },
  (table) => [
    unique('intersection_cube_members_key').on(table.cubeId, table.memberIds),
    // Answers "which intersections use this member" (guards for member changes and deletes).
    index('intersection_member_ids_idx').using('gin', table.memberIds),
    check(
      'intersection_member_ids_check',
      sql`cardinality(${table.memberIds}) >= 1 AND array_position(${table.memberIds}, NULL) IS NULL`,
    ),
  ],
);

export const measure = pgTable(
  'measure',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    cubeId: bigint('cube_id', { mode: 'number' })
      .notNull()
      .references(() => cube.id),
    displayOrder: integer('display_order').notNull().default(0),
    /** Same shape as the domain `Aggregation`. */
    aggregation: jsonb('aggregation').notNull(),
    editable: boolean('editable').notNull().default(false),
    /** Optional per-dimension restriction: dimension id -> editable level ids. */
    editableLevels: jsonb('editable_levels'),
    spreadFallback: text('spread_fallback').notNull().default('equal'),
    validation: jsonb('validation'),
    /** D21/D22: `{ baselineMeasureId, reasonRequiredAbovePct? }` when the measure overrides a baseline. */
    override: jsonb('override'),
    /** Same shape as the domain `NumberFormat`. */
    numberFormat: jsonb('number_format').notNull(),
  },
  (table) => [
    unique('measure_code_key').on(table.code),
    index('measure_cube_idx').on(table.cubeId),
    check('measure_code_not_empty', sql`length(trim(${table.code})) > 0`),
    check('measure_name_not_empty', sql`length(trim(${table.name})) > 0`),
    check(
      'measure_aggregation_object',
      sql`jsonb_typeof(${table.aggregation}) = 'object' AND ${table.aggregation} ? 'default'`,
    ),
    check('measure_number_format_object', sql`jsonb_typeof(${table.numberFormat}) = 'object'`),
    check(
      'measure_editable_levels_object',
      sql`${table.editableLevels} IS NULL OR jsonb_typeof(${table.editableLevels}) = 'object'`,
    ),
    check(
      'measure_validation_object',
      sql`${table.validation} IS NULL OR jsonb_typeof(${table.validation}) = 'object'`,
    ),
    check(
      'measure_override_object',
      sql`${table.override} IS NULL OR (jsonb_typeof(${table.override}) = 'object' AND ${table.override} ? 'baselineMeasureId')`,
    ),
    check('measure_spread_fallback_check', sql`${table.spreadFallback} IN ('equal', 'reject')`),
  ],
);
