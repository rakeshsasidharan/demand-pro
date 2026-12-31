import { gunzipSync, gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  auditChangesKey,
  AUDIT_CHANGES_PREFIX,
  buildChangeSummary,
  ChangeSummaryFormatError,
  decodeChangeSummary,
  encodeChangeSummary,
} from './change_summary';
import { historyFixture } from './test_support';

describe('change summaries', () => {
  it('keeps each changed cell as main item ids and a week id, with nulls as NaN', () => {
    const f = historyFixture();
    const [a, b] = f.turinItems as [string, string];
    const summary = buildChangeSummary(f.structure, [
      { row: f.rowOf(a), week: 0, previous: null, value: 10 },
      { row: f.rowOf(a), week: 1, previous: 4, value: null },
      { row: f.rowOf(b), week: 0, previous: 1, value: 2 },
    ]);
    expect(summary.cubeId).toBe(f.structure.cubeId);
    expect(summary.tuples).toHaveLength(2);
    expect(summary.tuples[0]).toContain(a);
    expect(summary.weekIds).toEqual([f.structure.weekIds[0], f.structure.weekIds[1]]);
    expect([...summary.tupleIndex]).toEqual([0, 0, 1]);
    expect([...summary.weekIndex]).toEqual([0, 1, 0]);
    expect(Number.isNaN(summary.previous[0])).toBe(true);
    expect(Number.isNaN(summary.value[1])).toBe(true);

    const decoded = decodeChangeSummary(encodeChangeSummary(summary));
    expect(decoded.tuples).toEqual(summary.tuples);
    expect(decoded.weekIds).toEqual(summary.weekIds);
    expect([...decoded.tupleIndex]).toEqual([...summary.tupleIndex]);
    expect([...decoded.weekIndex]).toEqual([...summary.weekIndex]);
    expect([...decoded.previous]).toEqual([...summary.previous]);
    expect([...decoded.value]).toEqual([...summary.value]);
  });

  it('refuses rows and weeks the cube does not have', () => {
    const f = historyFixture();
    expect(() =>
      buildChangeSummary(f.structure, [{ row: -1, week: 0, previous: 1, value: 2 }]),
    ).toThrow(RangeError);
    expect(() =>
      buildChangeSummary(f.structure, [
        { row: 0, week: f.structure.weekCount, previous: 1, value: 2 },
      ]),
    ).toThrow(RangeError);
  });

  it('refuses bytes that are not a summary', () => {
    expect(() => decodeChangeSummary(new Uint8Array([1, 2]))).toThrow(ChangeSummaryFormatError);
    expect(() => decodeChangeSummary(gzipSync(Buffer.from([1])))).toThrow(/truncated/);
    const header = Buffer.from(JSON.stringify({ cubeId: 'c', dimensionIds: [] }));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(header.length);
    expect(() => decodeChangeSummary(gzipSync(Buffer.concat([prefix, header])))).toThrow(
      /header is not valid/,
    );
  });

  it('refuses a summary whose indexes point past its lists, or with trailing bytes', () => {
    const f = historyFixture();
    const summary = buildChangeSummary(f.structure, [{ row: 0, week: 0, previous: 1, value: 2 }]);
    const broken = { ...summary, tupleIndex: Int32Array.from([3]) };
    expect(() => decodeChangeSummary(encodeChangeSummary(broken))).toThrow(
      ChangeSummaryFormatError,
    );
    const raw = gunzipSync(encodeChangeSummary(summary));
    expect(() => decodeChangeSummary(gzipSync(Buffer.concat([raw, Buffer.alloc(8)])))).toThrow(
      /trailing/,
    );
  });

  it('names one blob per audit row under audit-changes/', () => {
    expect(auditChangesKey('12', 345, 6)).toBe('audit-changes/12/000000000345-00006.bin');
    expect(auditChangesKey('12', 345, 6).startsWith(AUDIT_CHANGES_PREFIX)).toBe(true);
  });
});
