import { Readable } from 'node:stream';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { forEachLine, withoutBom } from './line_reader';

async function lines(chunks: Buffer[], base = 0) {
  const seen: Array<{ text: string; start: number; end: number }> = [];
  const total = await forEachLine(Readable.from(chunks), base, (text, start, end) => {
    seen.push({ text, start, end });
  });
  return { seen, total };
}

describe('forEachLine', () => {
  it('reports lines with byte offsets, dropping the line break and a carriage return', async () => {
    const { seen, total } = await lines([Buffer.from('a,b\r\ncé,d\n\nlast')]);
    expect(seen).toEqual([
      { text: 'a,b', start: 0, end: 5 },
      { text: 'cé,d', start: 5, end: 11 },
      { text: '', start: 11, end: 12 },
      { text: 'last', start: 12, end: 16 },
    ]);
    expect(total).toBe(16);
  });

  it('starts counting at the base offset', async () => {
    const { seen } = await lines([Buffer.from('x\ny\n')], 100);
    expect(seen.map((l) => [l.start, l.end])).toEqual([
      [100, 102],
      [102, 104],
    ]);
  });

  it('waits for an asynchronous handler before the next line', async () => {
    const order: string[] = [];
    await forEachLine(Readable.from([Buffer.from('a\nb\n')]), 0, async (text) => {
      order.push(`start ${text}`);
      await Promise.resolve();
      order.push(`end ${text}`);
    });
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('gives the same lines however the bytes are cut into chunks, even inside a character (fuzz)', async () => {
    const text = 'α,1\r\nβγ,22\n\n"q,""x",3\nlast é';
    const bytes = Buffer.from(text, 'utf8');
    const whole = (await lines([bytes])).seen;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: bytes.length }), { maxLength: 8 }),
        async (cuts) => {
          const points = [...new Set(cuts)].sort((a, b) => a - b);
          const chunks: Buffer[] = [];
          let from = 0;
          for (const point of [...points, bytes.length]) {
            if (point > from) {
              chunks.push(bytes.subarray(from, point));
              from = point;
            }
          }
          expect((await lines(chunks)).seen).toEqual(whole);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('withoutBom', () => {
  it('drops one byte order mark', () => {
    expect(withoutBom('\uFEFFscenario_code')).toBe('scenario_code');
    expect(withoutBom('scenario_code')).toBe('scenario_code');
  });
});
