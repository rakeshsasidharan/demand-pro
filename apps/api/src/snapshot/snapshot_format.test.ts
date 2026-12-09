import { describe, expect, it } from 'vitest';
import { buildCubeStructure } from '../cube/structure';
import { randomCube } from '../cube/test_support';
import {
  decodeSnapshot,
  encodeSnapshot,
  isNewer,
  latestPointerKey,
  parseLatestPointer,
  parseSnapshotRequestKey,
  SnapshotFormatError,
  snapshotKey,
  snapshotPrefix,
  snapshotRequestKey,
  type SnapshotContent,
} from './snapshot_format';

function content(seed = 7): SnapshotContent {
  const fixture = randomCube({
    seed,
    dimensionCount: 2,
    maxDepth: 3,
    maxFanOut: 4,
    years: 1,
    weeksPerYear: 6,
    targetRows: 40,
    nullShare: 0.2,
    aggregations: { a: { default: 'sum' }, b: { default: 'average' } },
  });
  return {
    cubeId: '3',
    scenarioId: '9',
    modelVersion: 4,
    scenarioVersion: 12,
    structure: fixture.structure,
    values: fixture.values,
    writtenAt: new Date('2026-01-02T03:04:05Z'),
  };
}

describe('snapshot encoding', () => {
  it('round-trips the header and every measure, NaN included', async () => {
    const input = content();
    const decoded = await decodeSnapshot(await encodeSnapshot(input));
    expect(decoded.header).toMatchObject({
      format: 1,
      cubeId: '3',
      scenarioId: '9',
      modelVersion: 4,
      scenarioVersion: 12,
      rowCount: input.structure.rowCount,
      weekCount: input.structure.weekCount,
      writtenAt: '2026-01-02T03:04:05.000Z',
    });
    expect(decoded.header.rowIds).toEqual([...input.structure.rowIds]);
    expect(decoded.header.weekIds).toHaveLength(input.structure.weekCount);
    expect(decoded.header.measureIds).toEqual([...input.values.keys()]);
    for (const [id, column] of input.values) {
      const back = decoded.values.get(id) as Float64Array;
      expect(back.length).toBe(column.length);
      expect(column.some(Number.isNaN)).toBe(true);
      expect(Array.from(back, (v) => (Number.isNaN(v) ? 'nan' : v))).toEqual(
        Array.from(column, (v) => (Number.isNaN(v) ? 'nan' : v)),
      );
    }
  });

  it('keeps the week index in time order', async () => {
    const input = content();
    const { header } = await decodeSnapshot(await encodeSnapshot(input));
    const { time } = input.structure;
    const leaves = [...time.ids.keys()].filter((member) => time.isLeaf[member] === 1);
    leaves.sort((a, b) => (time.leafLo[a] as number) - (time.leafLo[b] as number));
    expect(header.weekIds).toEqual(leaves.map((member) => time.ids[member]));
  });

  it('compresses the value blocks', async () => {
    const { structure } = content();
    const size = structure.rowCount * structure.weekCount;
    const flat = new Float64Array(size).fill(5);
    const noisy = Float64Array.from({ length: size }, (_, i) => Math.sin(i * 12.9898) * 1e6);
    const compressedFlat = await encodeSnapshot({ ...content(), values: new Map([['m', flat]]) });
    const compressedNoisy = await encodeSnapshot({ ...content(), values: new Map([['m', noisy]]) });
    expect(compressedFlat.length).toBeLessThan(compressedNoisy.length);
  });

  it('rejects a column whose length does not match the structure', async () => {
    await expect(
      encodeSnapshot({ ...content(), values: new Map([['a', new Float64Array(3)]]) }),
    ).rejects.toThrow(SnapshotFormatError);
  });

  it('round-trips a cube with no rows', async () => {
    const empty = buildCubeStructure({
      cubeId: '1',
      dimensionIds: content().structure.dimensionIds.slice(0, 1),
      timeDimensionId: content().structure.timeDimensionId,
      dimensions: content().structure.dimensions.slice(0, 1),
      time: content().structure.time,
      intersections: [],
    });
    const decoded = await decodeSnapshot(
      await encodeSnapshot({
        ...content(),
        structure: empty,
        values: new Map([['a', new Float64Array(0)]]),
      }),
    );
    expect(decoded.header.rowCount).toBe(0);
    expect(decoded.values.get('a')?.length).toBe(0);
  });
});

describe('snapshot decoding rejects damaged data', () => {
  it('rejects bad magic and tiny buffers', async () => {
    await expect(decodeSnapshot(Buffer.from('nope'))).rejects.toThrow(/bad magic/);
    const good = await encodeSnapshot(content());
    good[0] = 0x58;
    await expect(decodeSnapshot(good)).rejects.toThrow(/bad magic/);
  });

  it('rejects truncation in the header and in a value block', async () => {
    const good = await encodeSnapshot(content());
    await expect(decodeSnapshot(good.subarray(0, 14))).rejects.toThrow(/truncated/);
    await expect(decodeSnapshot(good.subarray(0, good.length - 3))).rejects.toThrow(/truncated/);
  });

  it('rejects trailing bytes', async () => {
    const good = await encodeSnapshot(content());
    await expect(decodeSnapshot(Buffer.concat([good, Buffer.from([0])]))).rejects.toThrow(
      /trailing/,
    );
  });

  it('rejects a header that is not JSON or not shaped right', async () => {
    const make = (header: string): Buffer => {
      const body = Buffer.from(header);
      const prefix = Buffer.alloc(12);
      prefix.write('DPSNAP01');
      prefix.writeUInt32LE(body.length, 8);
      return Buffer.concat([prefix, body]);
    };
    await expect(decodeSnapshot(make('{nope'))).rejects.toThrow(/not valid JSON/);
    await expect(decodeSnapshot(make('{"format":2}'))).rejects.toThrow(/header is not valid/);
    await expect(decodeSnapshot(make('null'))).rejects.toThrow(/header is not valid/);
  });

  it('rejects a value block that is not gzip or has the wrong size', async () => {
    const good = await encodeSnapshot({
      ...content(),
      values: new Map([['a', content().values.values().next().value as Float64Array]]),
    });
    // Flip bytes inside the gzip stream.
    const broken = Buffer.from(good);
    for (let at = broken.length - 20; at < broken.length - 8; at += 1) {
      broken[at] = (broken[at] as number) ^ 0xff;
    }
    await expect(decodeSnapshot(broken)).rejects.toThrow(SnapshotFormatError);
  });
});

describe('keys', () => {
  const target = { cubeId: 3, scenarioId: '9' };

  it('builds the documented key scheme', () => {
    expect(snapshotPrefix(target)).toBe('snapshots/3/9/');
    expect(snapshotKey(target, 4, 12)).toBe('snapshots/3/9/4-12.bin');
    expect(latestPointerKey(target)).toBe('snapshots/3/9/latest.json');
    expect(snapshotRequestKey(target, 'abc-123')).toBe('snapshot-requests/3/9/abc-123.json');
  });

  it('refuses ids that could change the key', () => {
    expect(() => snapshotPrefix({ cubeId: '../x', scenarioId: 1 })).toThrow(RangeError);
    expect(() => snapshotKey(target, -1, 0)).toThrow(RangeError);
    expect(() => snapshotRequestKey(target, '../up')).toThrow(RangeError);
  });

  it('parses only well-formed request markers', () => {
    expect(parseSnapshotRequestKey('snapshot-requests/3/9/abc.json')).toEqual({
      cubeId: '3',
      scenarioId: '9',
    });
    for (const key of [
      'snapshot-requests/3/9/abc.txt',
      'snapshot-requests/x/9/abc.json',
      'snapshots/3/9/1-1.bin',
      'snapshot-requests/3/9/../abc.json',
      'snapshot-requests/3/9/a/b.json',
    ]) {
      expect(parseSnapshotRequestKey(key), key).toBeUndefined();
    }
  });

  it('parses pointers and orders snapshots by model then scenario version', () => {
    const pointer = {
      key: 'snapshots/3/9/4-12.bin',
      modelVersion: 4,
      scenarioVersion: 12,
      writtenAt: '2026-01-01T00:00:00Z',
    };
    expect(parseLatestPointer(JSON.stringify(pointer))).toEqual(pointer);
    expect(parseLatestPointer('{"key":1}')).toBeUndefined();
    expect(parseLatestPointer('garbage')).toBeUndefined();
    expect(isNewer({ modelVersion: 5, scenarioVersion: 0 }, pointer)).toBe(true);
    expect(isNewer({ modelVersion: 4, scenarioVersion: 13 }, pointer)).toBe(true);
    expect(isNewer({ modelVersion: 4, scenarioVersion: 12 }, pointer)).toBe(false);
    expect(isNewer({ modelVersion: 3, scenarioVersion: 99 }, pointer)).toBe(false);
  });
});
