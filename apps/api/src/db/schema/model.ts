import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/** Tech spec §4.3. The deepest hierarchy a dimension may have (§4.2). */
export const MAX_LEVELS_PER_DIMENSION = 10;

export const dimension = pgTable(
  'dimension',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** Stable, user-facing code. */
    code: text('code').notNull(),
    name: text('name').notNull(),
    kind: text('kind').notNull().default('standard'),
  },
  (table) => [
    unique('dimension_code_key').on(table.code),
    check('dimension_code_not_empty', sql`length(trim(${table.code})) > 0`),
    check('dimension_name_not_empty', sql`length(trim(${table.name})) > 0`),
    check('dimension_kind_check', sql`${table.kind} IN ('standard', 'time')`),
    // Exactly one time dimension (the other half is the model service creating it).
    uniqueIndex('dimension_single_time_idx')
      .on(table.kind)
      .where(sql`${table.kind} = 'time'`),
  ],
);

export const dimensionLevel = pgTable(
  'dimension_level',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    dimensionId: bigint('dimension_id', { mode: 'number' })
      .notNull()
      .references(() => dimension.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** 0 is the top level, below the system root "All". */
    depth: integer('depth').notNull(),
  },
  (table) => [
    unique('dimension_level_depth_key').on(table.dimensionId, table.depth),
    unique('dimension_level_name_key').on(table.dimensionId, table.name),
    // Target of the composite foreign key that keeps a member's level in its own dimension.
    unique('dimension_level_id_dimension_key').on(table.id, table.dimensionId),
    check('dimension_level_name_not_empty', sql`length(trim(${table.name})) > 0`),
    // With the unique (dimension, depth) this caps a dimension at 10 levels.
    check(
      'dimension_level_depth_check',
      sql`${table.depth} BETWEEN 0 AND ${sql.raw(String(MAX_LEVELS_PER_DIMENSION - 1))}`,
    ),
  ],
);

export const member = pgTable(
  'member',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    dimensionId: bigint('dimension_id', { mode: 'number' })
      .notNull()
      .references(() => dimension.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    /** Null only for the system root "All" of each dimension. */
    parentId: bigint('parent_id', { mode: 'number' }),
    /** Null only for the root, which sits above level 0. */
    levelId: bigint('level_id', { mode: 'number' }),
    sortOrder: integer('sort_order').notNull().default(0),
    /** Server-maintained by triggers: true while the member has no children. */
    isLeaf: boolean('is_leaf').notNull().default(true),
    attributes: jsonb('attributes'),
    /** Time members only; written by the calendar generator. */
    startDate: date('start_date', { mode: 'string' }),
    endDate: date('end_date', { mode: 'string' }),
    status: text('status'),
  },
  (table) => [
    unique('member_dimension_code_key').on(table.dimensionId, table.code),
    // Targets of the composite foreign keys below.
    unique('member_id_dimension_key').on(table.id, table.dimensionId),
    foreignKey({
      name: 'member_parent_fkey',
      columns: [table.parentId, table.dimensionId],
      foreignColumns: [table.id, table.dimensionId],
    }),
    foreignKey({
      name: 'member_level_fkey',
      columns: [table.levelId, table.dimensionId],
      foreignColumns: [dimensionLevel.id, dimensionLevel.dimensionId],
    }),
    index('member_parent_idx').on(table.parentId),
    index('member_level_idx').on(table.levelId),
    // One root per dimension.
    uniqueIndex('member_single_root_idx')
      .on(table.dimensionId)
      .where(sql`${table.parentId} IS NULL`),
    check('member_code_not_empty', sql`length(trim(${table.code})) > 0`),
    check('member_name_not_empty', sql`length(trim(${table.name})) > 0`),
    check('member_root_level_check', sql`(${table.parentId} IS NULL) = (${table.levelId} IS NULL)`),
    check(
      'member_attributes_object',
      sql`${table.attributes} IS NULL OR jsonb_typeof(${table.attributes}) = 'object'`,
    ),
    check(
      'member_period_dates_check',
      sql`(${table.startDate} IS NULL) = (${table.endDate} IS NULL) AND (${table.startDate} IS NULL OR ${table.startDate} <= ${table.endDate})`,
    ),
    check(
      'member_status_check',
      sql`${table.status} IS NULL OR ${table.status} IN ('open', 'closed')`,
    ),
  ],
);

/** A single row (id = 1): the time configuration of §4.2. */
export const timeConfiguration = pgTable(
  'time_configuration',
  {
    id: smallint('id').primaryKey().default(1),
    type: text('type').notNull(),
    fiscalYearStartMonth: smallint('fiscal_year_start_month'),
    /** ISO weekday: 1 = Monday ... 7 = Sunday. */
    fiscalYearStartWeekday: smallint('fiscal_year_start_weekday'),
    weekStartDay: smallint('week_start_day').notNull(),
    horizonStartYear: integer('horizon_start_year').notNull(),
    horizonEndYear: integer('horizon_end_year').notNull(),
    closedThrough: date('closed_through', { mode: 'string' }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('time_configuration_single_row', sql`${table.id} = 1`),
    check(
      'time_configuration_type_check',
      sql`${table.type} IN ('gregorian_iso', 'fiscal_445', 'fiscal_454', 'fiscal_544')`,
    ),
    check('time_configuration_week_start_check', sql`${table.weekStartDay} IN (1, 7)`),
    check(
      'time_configuration_horizon_check',
      sql`${table.horizonStartYear} BETWEEN 1900 AND 2200 AND ${table.horizonEndYear} BETWEEN 1900 AND 2200 AND ${table.horizonEndYear} >= ${table.horizonStartYear}`,
    ),
    check(
      'time_configuration_fiscal_check',
      // A NULL result would pass a CHECK, so fiscal types must say IS NOT NULL explicitly.
      sql`(${table.type} = 'gregorian_iso' AND ${table.fiscalYearStartMonth} IS NULL AND ${table.fiscalYearStartWeekday} IS NULL)
        OR (${table.type} <> 'gregorian_iso' AND ${table.fiscalYearStartMonth} IS NOT NULL AND ${table.fiscalYearStartWeekday} IS NOT NULL
            AND ${table.fiscalYearStartMonth} BETWEEN 1 AND 12 AND ${table.fiscalYearStartWeekday} BETWEEN 1 AND 7)`,
    ),
  ],
);
