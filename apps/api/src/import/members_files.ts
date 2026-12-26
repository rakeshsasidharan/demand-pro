import type { CsvSource } from './source';

export const LEVELS_HEADER = ['dimension_code', 'depth', 'name'] as const;
export const MEMBERS_HEADER = [
  'dimension_code',
  'code',
  'name',
  'parent_code',
  'depth',
  'sort_order',
  'attributes',
] as const;

export interface MembersFiles {
  readonly levels?: CsvSource;
  readonly members: CsvSource;
}
