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
