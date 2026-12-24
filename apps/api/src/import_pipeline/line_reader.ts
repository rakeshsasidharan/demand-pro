import type { Readable } from 'node:stream';

const NEWLINE = 10;
const RETURN = 13;
const BOM = 0xfeff;

/**
 * Called for each line: its text without the line break (a trailing carriage return is
 * dropped), the byte offset of its first byte and the byte offset just past its line break (the
 * end of the file for an unterminated last line). Offsets are relative to `baseOffset`.
 */
export type LineHandler = (text: string, start: number, end: number) => void | Promise<void>;

/**
 * Reads raw bytes line by line without keeping more than one line and one chunk in memory.
 * Lines are decoded as UTF-8 only once complete, so a character split across chunks is whole.
 * Offsets are bytes, which is what a ranged read needs. A handler may return a promise; the
 * reader waits for it before the next line (used for spilling to disk).
 */
export async function forEachLine(
  stream: Readable,
  baseOffset: number,
  onLine: LineHandler,
): Promise<number> {
  let carry: Buffer | undefined;
  let carryStart = baseOffset;
  let chunkStart = baseOffset;
  const emit = async (bytes: Buffer, from: number, to: number, start: number, end: number) => {
    const stop = to > from && bytes[to - 1] === RETURN ? to - 1 : to;
    const result = onLine(bytes.toString('utf8', from, stop), start, end);
    if (result !== undefined) {
      await result;
    }
  };
  for await (const piece of stream as AsyncIterable<Buffer | string>) {
    const chunk = typeof piece === 'string' ? Buffer.from(piece, 'utf8') : piece;
    let position = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, position);
      if (newline === -1) {
        break;
      }
      const end = chunkStart + newline + 1;
      if (carry === undefined) {
        await emit(chunk, position, newline, chunkStart + position, end);
      } else {
        const whole = Buffer.concat([carry, chunk.subarray(position, newline)]);
        carry = undefined;
        await emit(whole, 0, whole.length, carryStart, end);
      }
      position = newline + 1;
    }
    if (position < chunk.length) {
      const rest = chunk.subarray(position);
      if (carry === undefined) {
        carryStart = chunkStart + position;
        carry = Buffer.from(rest);
      } else {
        carry = Buffer.concat([carry, rest]);
      }
    }
    chunkStart += chunk.length;
  }
  if (carry !== undefined) {
    await emit(carry, 0, carry.length, carryStart, chunkStart);
  }
  return chunkStart;
}

/** The header line without a UTF-8 byte order mark. */
export function withoutBom(line: string): string {
  return line.charCodeAt(0) === BOM ? line.slice(1) : line;
}
