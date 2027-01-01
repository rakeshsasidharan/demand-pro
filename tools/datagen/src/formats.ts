/**
 * The CSV files of a fixture. This is the contract the importer (#13) reads; the generator
 * writes it and `validateFixture` checks it. Files are UTF-8, comma separated, LF terminated,
 * with a header row (RFC 4180 quoting). An empty field is null.
 *
 * | File                      | Columns                                                                                    |
 * | ------------------------- | ------------------------------------------------------------------------------------------ |
 * | `dimensions.csv`          | code, name, main_item (the main item's name, for example `Server Type`)                    |
 * | `attributes.csv`          | dimension_code, code, name, worksheet_row (`true` for an attribute a worksheet groups rows by) |
 * | `attribute_values.csv`     | dimension_code, attribute_code, code, description (the value lists of every attribute)                  |
 * | `items_<dimension>.csv`   | the main items file of tech spec §5: code, name, then one column per attribute code        |
 * | `time_configuration.csv`  | type, week_start_day, horizon_start_year, horizon_end_year, fiscal_year_start_month, fiscal_year_start_weekday, closed_through |
 * | `scenarios.csv`           | code, name, is_default                                                                     |
 * | `cubes.csv`               | code, name, dimension_codes (pipe separated, in cube order)                                  |
 * | `measures.csv`            | cube_code, code, name, display_order, aggregation, editable, spread_fallback, validation, number_format |
 * | `intersections_<cube>.csv`| one column per cube dimension (named by its code), holding leaf member codes                |
 * | `values_<cube>.csv`       | scenario_code, measure_code, one column per cube dimension, then one column per week code   |
 *
 * `attribute_values.csv`: the value lists of every attribute, in the order of their first main
 * item. The description of a value of an attribute cut from a level is the name of the level member
 * it came from; a free-form value is its own code and description. The seed imports it per
 * attribute as the attribute value file (`code,description`, tech spec §5) before the main items
 * files, which only name values the lists have (#264).
 *
 * `items_<dimension>.csv`: one row per main item, in display order. Every column after `name` is
 * headed by an attribute code listed for the dimension in `attributes.csv`, in the same order,
 * and holds a value code; an empty cell is the blank value `-`. The `items` import reads the
 * file as it is.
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
  attributes: 'attributes.csv',
  attributeValues: 'attribute_values.csv',
  time: 'time_configuration.csv',
  scenarios: 'scenarios.csv',
  cubes: 'cubes.csv',
  measures: 'measures.csv',
  manifest: 'manifest.json',
  items: (dimensionCode: string): string => `items_${dimensionCode.toLowerCase()}.csv`,
  intersections: (cubeCode: string): string => `intersections_${cubeCode.toLowerCase()}.csv`,
  values: (cubeCode: string): string => `values_${cubeCode.toLowerCase()}.csv`,
} as const;

export const HEADERS = {
  dimensions: ['code', 'name', 'main_item'],
  attributes: ['dimension_code', 'code', 'name', 'worksheet_row'],
  attributeValues: ['dimension_code', 'attribute_code', 'code', 'description'],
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
