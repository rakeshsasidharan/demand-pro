export const PACKAGE_NAME = '@demandpro/hierarchy';

export { buildDimensionIndex } from './dimension_index';
export type { DimensionIndex } from './dimension_index';
export { buildIntersectionIndex, decodeCubeIntersections } from './intersection_index';
export type {
  CubeIntersections,
  IntersectionIndex,
  IntersectionIndexInput,
} from './intersection_index';

export {
  TIME_AXIS_ID,
  collapseAll,
  createExpansion,
  deserializeExpansion,
  expandAll,
  isExpanded,
  pathKey,
  reveal,
  serializeExpansion,
  setGlobalDepth,
  toggle,
} from './expansion';
export type {
  AxisExpansion,
  NodePath,
  OverrideState,
  PathNode,
  SerializedExpansion,
} from './expansion';

export { createRowProjector, projectRows } from './row_projection';
export type {
  MeasureRow,
  MemberFilter,
  MemberRow,
  MemberSort,
  ProjectedRow,
  ProjectionMeasure,
  RowProjectionInput,
} from './row_projection';
export { filterKeepSet, isFilterActive } from './member_filter';
export { searchMembers } from './search';
export type { SearchInput, SearchResult } from './search';

export {
  bandCountOf,
  buildHeaderBands,
  createColumnProjector,
  projectColumns,
} from './column_projection';
export type {
  ColumnProjectionOptions,
  HeaderBand,
  HeaderCell,
  ProjectedTimeAxis,
  TimeColumn,
  TimeHorizon,
} from './column_projection';
export {
  buildAttributeDimensionIndex,
  decodeIndexColumn,
  buildRowTuples,
  collapseAllRows,
  createAttributeRowProjector,
  createRowExpansion,
  expandAllRows,
  isAttributeFilterActive,
  isRowExpanded,
  projectAttributeRows,
  resolveRowAxes,
  revealRow,
  rowPathKey,
  searchRowPaths,
  setRowDepth,
  toggleRow,
} from './attribute_rows';
export type {
  AttributeDimensionIndex,
  AttributeMembersInput,
  AttributeIndex,
  AttributeRowFilter,
  ExpansionOverride,
  GroupRow,
  MeasureRowOfPath,
  ProjectedRowOfPath,
  ProjectionMeasure as AttributeProjectionMeasure,
  RowAxis,
  RowExpansion,
  RowProjectionOfPathInput,
  RowSort,
  RowTuples,
  TupleCube,
} from './attribute_rows';
