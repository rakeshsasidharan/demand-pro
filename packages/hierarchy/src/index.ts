export const PACKAGE_NAME = '@demandpro/hierarchy';

export { buildDimensionIndex } from './dimension_index';
export type { DimensionIndex } from './dimension_index';
export { buildIntersectionIndex, decodeCubeIntersections } from './intersection_index';
export type {
  CubeIntersections,
  IntersectionIndex,
  IntersectionIndexInput,
} from './intersection_index';
