import type { Aggregation, MeasureDefinition } from '@demandpro/domain';
import type pg from 'pg';

/** What a cell query needs to know about the model, read once per `model_version`. */
export interface QueryMeasure {
  readonly id: string;
  readonly cubeId: string;
  readonly aggregation: Aggregation;
  readonly editable: boolean;
  readonly spreadFallback: MeasureDefinition['spreadFallback'];
  readonly validation: MeasureDefinition['validation'];
  readonly numberFormat: Pick<MeasureDefinition['numberFormat'], 'decimals'>;
  /** D21/D22: the baseline measure and reason threshold when this measure is an override. */
  readonly override: MeasureDefinition['override'];
  /** Dimension id → level ids the measure may be edited at; absent means no restriction. */
  readonly editableLevels: Readonly<Record<string, readonly string[]>> | undefined;
}

export interface QueryWorksheet {
  readonly id: string;
  readonly rowDimensionIds: readonly string[];
  readonly slicerDimensionIds: readonly string[];
  readonly measureIds: readonly string[];
}

export interface QueryContext {
  readonly modelVersion: number;
  readonly worksheets: ReadonlyMap<string, QueryWorksheet>;
  readonly measures: ReadonlyMap<string, QueryMeasure>;
  /** Level id → level index (depth + 1; the system root is level 0), across all dimensions. */
  readonly levelIndexById: ReadonlyMap<string, number>;
  readonly closedWeekIds: ReadonlySet<string>;
  readonly scenarioIds: ReadonlySet<string>;
}

interface MeasureRow {
  id: string;
  cube_id: string;
  aggregation: Aggregation;
  editable: boolean;
  editable_levels: Record<string, string[]> | null;
  spread_fallback: MeasureDefinition['spreadFallback'];
  validation: MeasureDefinition['validation'] | null;
  override: MeasureDefinition['override'] | null;
  number_format: MeasureDefinition['numberFormat'];
}

/** Reads the query context in one repeatable-read transaction. */
export async function loadQueryContext(pool: pg.Pool): Promise<QueryContext> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const version = await client.query<{ version: string }>(
      'SELECT version::text AS version FROM model_version WHERE id = 1',
    );
    const worksheets = await client.query<{
      id: string;
      row_dimension_ids: string[];
      slicer_dimension_ids: string[];
      measure_ids: string[];
    }>(
      `SELECT id::text, row_dimension_ids::text[] AS row_dimension_ids,
              slicer_dimension_ids::text[] AS slicer_dimension_ids, measure_ids::text[] AS measure_ids
         FROM worksheet`,
    );
    const measures = await client.query<MeasureRow>(
      `SELECT id::text, cube_id::text, aggregation, editable, editable_levels, spread_fallback,
              validation, override, number_format
         FROM measure`,
    );
    const levels = await client.query<{ id: string; depth: number }>(
      'SELECT id::text, depth FROM dimension_level',
    );
    const closed = await client.query<{ id: string }>(
      `SELECT m.id::text FROM member m JOIN dimension d ON d.id = m.dimension_id
        WHERE d.kind = 'time' AND m.status = 'closed' AND m.is_leaf`,
    );
    const scenarios = await client.query<{ id: string }>('SELECT id::text FROM scenario');
    await client.query('COMMIT');
    return {
      modelVersion: Number(version.rows[0]?.version ?? '0'),
      worksheets: new Map(
        worksheets.rows.map((row) => [
          row.id,
          {
            id: row.id,
            rowDimensionIds: row.row_dimension_ids,
            slicerDimensionIds: row.slicer_dimension_ids,
            measureIds: row.measure_ids,
          },
        ]),
      ),
      measures: new Map(
        measures.rows.map((row) => [
          row.id,
          {
            id: row.id,
            cubeId: row.cube_id,
            aggregation: row.aggregation,
            editable: row.editable,
            spreadFallback: row.spread_fallback,
            validation: row.validation ?? undefined,
            numberFormat: { decimals: row.number_format.decimals },
            override: row.override ?? undefined,
            editableLevels: row.editable_levels ?? undefined,
          },
        ]),
      ),
      levelIndexById: new Map(levels.rows.map((row) => [row.id, row.depth + 1])),
      closedWeekIds: new Set(closed.rows.map((row) => row.id)),
      scenarioIds: new Set(scenarios.rows.map((row) => row.id)),
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Keeps the query context of the latest `model_version` seen, shared by the read and edit services. */
export class ModelContextCache {
  private context: QueryContext | undefined;
  private loading: Promise<QueryContext> | undefined;

  constructor(private readonly pool: pg.Pool) {}

  /** The context for `modelVersion`, loaded once however many requests ask at the same time. */
  async get(modelVersion: number): Promise<QueryContext> {
    if (this.context?.modelVersion === modelVersion) {
      return this.context;
    }
    this.loading ??= loadQueryContext(this.pool)
      .then((context) => {
        this.context = context;
        return context;
      })
      .finally(() => {
        this.loading = undefined;
      });
    return this.loading;
  }
}
