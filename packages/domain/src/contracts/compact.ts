import { z } from 'zod';
import { AttributeValueSchema, IdSchema } from '../primitives';

const NonNegativeInt = z.number().int().nonnegative();

/** Members of one dimension in parallel (columnar) arrays, tech spec §8.2. */
export const CompactMembersSchema = z
  .strictObject({
    ids: z.array(IdSchema),
    codes: z.array(z.string()),
    names: z.array(z.string()),
    /** Index into the arrays; -1 for the root. */
    parentIndex: z.array(z.number().int().min(-1)),
    levelIndex: z.array(NonNegativeInt),
    sortOrder: z.array(z.number().int()),
    isLeaf: z.array(z.boolean()),
    /** One column per attribute, each as long as `ids`. */
    attributes: z.record(z.string(), z.array(AttributeValueSchema)).optional(),
  })
  .superRefine((members, ctx) => {
    const count = members.ids.length;
    const columns = ['codes', 'names', 'parentIndex', 'levelIndex', 'sortOrder', 'isLeaf'] as const;
    for (const column of columns) {
      if (members[column].length !== count) {
        ctx.addIssue({
          code: 'custom',
          path: [column],
          message: `must have ${count} entries to match ids, got ${members[column].length}`,
        });
      }
    }
    for (const [name, column] of Object.entries(members.attributes ?? {})) {
      if (column.length !== count) {
        ctx.addIssue({
          code: 'custom',
          path: ['attributes', name],
          message: `must have ${count} entries to match ids, got ${column.length}`,
        });
      }
    }
    members.parentIndex.forEach((parent, index) => {
      if (parent >= count) {
        ctx.addIssue({
          code: 'custom',
          path: ['parentIndex', index],
          message: `parent index ${parent} is out of range`,
        });
      }
    });
  });
export type CompactMembers = z.infer<typeof CompactMembersSchema>;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Intersections as a base64 little-endian Int32Array of leaf positions (§8.2). */
export const CompactIntersectionsSchema = z
  .strictObject({
    /** Number of cube dimensions; entries per intersection. */
    stride: z.number().int().positive(),
    count: NonNegativeInt,
    data: z.string().regex(BASE64, 'must be base64'),
  })
  .superRefine((payload, ctx) => {
    const expectedBytes = payload.stride * payload.count * 4;
    const actualBytes = Math.floor((payload.data.replace(/=+$/, '').length * 3) / 4);
    if (actualBytes !== expectedBytes) {
      ctx.addIssue({
        code: 'custom',
        path: ['data'],
        message: `expected ${expectedBytes} bytes for ${payload.count} intersections of stride ${payload.stride}, got ${actualBytes}`,
      });
    }
  });
export type CompactIntersections = z.infer<typeof CompactIntersectionsSchema>;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += ALPHABET[(triple >> 18) & 63];
    out += ALPHABET[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? ALPHABET[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? ALPHABET[triple & 63] : '=';
  }
  return out;
}

function base64ToBytes(data: string): Uint8Array {
  const clean = data.replace(/=+$/, '');
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (const char of clean) {
    buffer = (buffer << 6) | ALPHABET.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (buffer >> bits) & 0xff;
    }
  }
  return bytes;
}

/** Encodes leaf positions (row-major, `stride` per intersection) as a compact payload. */
export function encodeIntersections(positions: Int32Array, stride: number): CompactIntersections {
  if (!Number.isInteger(stride) || stride < 1) {
    throw new RangeError('stride must be a positive integer');
  }
  if (positions.length % stride !== 0) {
    throw new RangeError(
      `position count ${positions.length} is not a multiple of stride ${stride}`,
    );
  }
  const bytes = new Uint8Array(positions.length * 4);
  const view = new DataView(bytes.buffer);
  positions.forEach((position, index) => view.setInt32(index * 4, position, true));
  return {
    stride,
    count: positions.length / stride,
    data: bytesToBase64(bytes),
  };
}

/** Decodes a validated compact payload back to leaf positions. */
export function decodeIntersections(payload: CompactIntersections): Int32Array {
  const parsed = CompactIntersectionsSchema.parse(payload);
  const bytes = base64ToBytes(parsed.data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Int32Array(parsed.stride * parsed.count);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt32(i * 4, true);
  return out;
}

/** Packs members into columnar form. Parents must precede nothing in particular; indices are positional. */
export function encodeMembers(
  members: readonly {
    id: string;
    code: string;
    name: string;
    parentId?: string | undefined;
    levelIndex: number;
    sortOrder: number;
    isLeaf: boolean;
    attributes?: Record<string, z.infer<typeof AttributeValueSchema>> | undefined;
  }[],
): CompactMembers {
  const indexById = new Map(members.map((m, i) => [m.id, i] as const));
  const attributeNames = new Set<string>();
  for (const m of members)
    for (const key of Object.keys(m.attributes ?? {})) attributeNames.add(key);
  const attributes: Record<string, z.infer<typeof AttributeValueSchema>[]> = {};
  for (const name of attributeNames) {
    attributes[name] = members.map((m) => m.attributes?.[name] ?? null);
  }
  return {
    ids: members.map((m) => m.id),
    codes: members.map((m) => m.code),
    names: members.map((m) => m.name),
    parentIndex: members.map((m) => {
      if (m.parentId === undefined) return -1;
      const index = indexById.get(m.parentId);
      if (index === undefined)
        throw new RangeError(`parent "${m.parentId}" of "${m.id}" not found`);
      return index;
    }),
    levelIndex: members.map((m) => m.levelIndex),
    sortOrder: members.map((m) => m.sortOrder),
    isLeaf: members.map((m) => m.isLeaf),
    ...(attributeNames.size > 0 ? { attributes } : {}),
  };
}
