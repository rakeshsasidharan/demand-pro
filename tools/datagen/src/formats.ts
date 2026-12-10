/**
 * The CSV files of a fixture. This is the contract the importer (#13) reads; the generator
 * writes it and `validateFixture` checks it. Files are UTF-8, comma separated, LF terminated,
 * with a header row (RFC 4180 quoting). An empty field is null.
 *
 * | File                      | Columns                                                                                    |
 * | ------------------------- | ------------------------------------------------------------------------------------------ |
 * | `dimensions.csv`          | code, name                                                                                 |
 * | `levels.csv`              | dimension_code, depth, name (depth 0 is the top level, below the system root "All")         |
 * | `members.csv`             | dimension_code, code, name, parent_code, depth, sort_order, attributes                      |
 * | `time_configuration.csv`  | type, week_start_day, horizon_start_year, horizon_end_year, fiscal_year_start_month, fiscal_year_start_weekday, closed_through |
 * | `scenarios.csv`           | code, name, is_default                                                                     |
 * | `cubes.csv`               | code, name, dimension_codes (pipe separated, in cube order)                                  |
 * | `measures.csv`            | cube_code, code, name, display_order, aggregation, editable, spread_fallback, validation, number_format |
 * | `intersections_<cube>.csv`| one column per cube dimension (named by its code), holding leaf member codes                |
 * | `values_<cube>.csv`       | scenario_code, measure_code, one column per cube dimension, then one column per week code   |
 *
 * `members.csv`: an empty `parent_code` means a child of the dimension's system root "All",
 * which is never listed. `depth` is the level's depth. `attributes` is a JSON object of scalar
 * values, or empty.
 *
 * `measures.csv`: `aggregation`, `validation` and `number_format` are JSON objects shaped like
 * the domain types. Aggregation overrides name dimensions by code, and `TIME` is the time
 * dimension. `editable` is `true` or `false`.
 *
 * `values_<cube>.csv` is a matrix: one row per scenario, measure and intersection, one column
 * per week of the horizon (codes from `packages/calendar`, e.g. `Y2025-W01`). The key columns
 * are leaf member codes. A cell holds a decimal number, or is empty for no data (null, which
 * is not zero).
 */
export const FILES = {
  dimensions: 'dimensions.csv',
  levels: 'levels.csv',
  members: 'members.csv',
  time: 'time_configuration.csv',
  scenarios: 'scenarios.csv',
  cubes: 'cubes.csv',
  measures: 'measures.csv',
  manifest: 'manifest.json',
  intersections: (cubeCode: string): string => `intersections_${cubeCode.toLowerCase()}.csv`,
  values: (cubeCode: string): string => `values_${cubeCode.toLowerCase()}.csv`,
} as const;

export const HEADERS = {
  dimensions: ['code', 'name'],
  levels: ['dimension_code', 'depth', 'name'],
  members: ['dimension_code', 'code', 'name', 'parent_code', 'depth', 'sort_order', 'attributes'],
  time: [
    'type',
    'week_start_day',
    'horizon_start_year',
    'horizon_end_year',
    'fiscal_year_start_month',
    'fiscal_year_start_weekday',
    'closed_through',
  ],
  scenarios: ['code', 'name', 'is_default'],
  cubes: ['code', 'name', 'dimension_codes'],
  measures: [
    'cube_code',
    'code',
    'name',
    'display_order',
    'aggregation',
    'editable',
    'spread_fallback',
    'validation',
    'number_format',
  ],
} as const;

export const VALUES_KEY_COLUMNS = ['scenario_code', 'measure_code'] as const;
export const DIMENSION_CODE_SEPARATOR = '|';
