import { describe, expect, it } from 'vitest';
import { CellValueSchema, IsoDateSchema, MemberSelectionSchema, VersionsSchema } from './index';

describe('primitives', () => {
  it('validates ISO dates as real calendar dates', () => {
    expect(IsoDateSchema.safeParse('2024-02-29').success).toBe(true);
    expect(IsoDateSchema.safeParse('2025-02-29').success).toBe(false);
    expect(IsoDateSchema.safeParse('2025-13-01').success).toBe(false);
    expect(IsoDateSchema.safeParse('2025-1-1').success).toBe(false);
  });

  it('treats null as a value distinct from zero', () => {
    expect(CellValueSchema.parse(null)).toBeNull();
    expect(CellValueSchema.parse(0)).toBe(0);
    expect(CellValueSchema.safeParse(undefined).success).toBe(false);
  });

  it('validates versions and member selections', () => {
    expect(VersionsSchema.safeParse({ model: 1, scenario: 1.5 }).success).toBe(false);
    expect(MemberSelectionSchema.safeParse({ d: 'm' }).success).toBe(true);
    expect(MemberSelectionSchema.safeParse({ d: 3 }).success).toBe(false);
  });
});
