import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTE_MODEL_FORMAT,
  allocateAttributeIds,
  decodeAnyDocument,
  decodeIndexColumn,
  encodeAttributeDocument,
  encodeIndexColumn,
  isAttributeDocument,
  resolveLegacyScope,
} from './attribute_document';
import { convertToAttributes } from './convert_attributes';
import { encodeDocument } from './document';
import { UnsupportedFormatError } from '../event_log/stored_format';
import { buildDemoDocument } from './test_support';
import { validateAttributeDocument } from './validate_attribute_document';
import fc from 'fast-check';

const here = fileURLToPath(new URL('.', import.meta.url));
const GOLDEN_2 = join(here, '__fixtures__', 'format_2', 'model_document.json.gz');

/** The small model the golden files hold: the same one as format 1, converted. */
const source = () => buildDemoDocument({ products: 3, locations: 2, years: 1 });
const goldenSource = () => convertToAttributes(source()).document;

describe('the attribute document format', () => {
  it('writes gzip-compressed JSON that starts with format 2 and keeps value columns as base64', async () => {
    const text = gunzipSync(await encodeAttributeDocument(goldenSource())).toString('utf8');
    expect(text.startsWith('{"format":2,')).toBe(true);
    expect(text).toContain('"valueIndex":{"');
  });

  it('matches the golden file of format 2 (regenerate with UPDATE_GOLDEN=1 only for a new format)', async () => {
    if (process.env['UPDATE_GOLDEN'] === '1') {
      mkdirSync(join(here, '__fixtures__', 'format_2'), { recursive: true });
      writeFileSync(GOLDEN_2, await encodeAttributeDocument(goldenSource()));
    }
    const decoded = await decodeAnyDocument(
      'golden model document',
      new Uint8Array(readFileSync(GOLDEN_2)),
    );
    expect(isAttributeDocument(decoded)).toBe(true);
    expect(decoded).toEqual(goldenSource());
    if (isAttributeDocument(decoded)) {
      expect(() => validateAttributeDocument(decoded)).not.toThrow();
    }
  });

  it('replays the golden file of format 1 through the reader that also reads format 2', async () => {
    const golden = new Uint8Array(
      readFileSync(join(here, '__fixtures__', 'format_1', 'model_document.json.gz')),
    );
    const decoded = await decodeAnyDocument('golden', golden);
    expect(decoded.format).toBe(1);
    expect(decoded).toEqual(source());
    // Converting what was read gives the format-2 golden file's model.
    expect(convertToAttributes(decoded).document).toEqual(goldenSource());
  });

  it('refuses a format it cannot read, in either direction', async () => {
    const stored = await encodeDocument(source(), 9);
    await expect(decodeAnyDocument('model document', stored)).rejects.toBeInstanceOf(
      UnsupportedFormatError,
    );
    expect(ATTRIBUTE_MODEL_FORMAT).toBe(2);
  });

  it('round-trips value-index columns (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 })), (values) => {
        expect([...decodeIndexColumn(encodeIndexColumn(Int32Array.from(values)))]).toEqual(values);
      }),
    );
    expect(() => decodeIndexColumn('AAA=')).toThrow(/whole 32-bit integers/);
  });

  it('allocates ids that are never reused', () => {
    const document = goldenSource();
    const first = allocateAttributeIds(document, 'value', 3);
    expect(first.ids).toEqual([
      String(document.nextId.value),
      String(document.nextId.value + 1),
      String(document.nextId.value + 2),
    ]);
    expect(first.document.nextId.value).toBe(document.nextId.value + 3);
    expect(document.nextId.value).toBe(first.document.nextId.value - 3);
    expect(() => allocateAttributeIds(document, 'value', -1)).toThrow(RangeError);
  });

  it('resolves old audit scopes: non-leaf members through legacyScopes, leaves as main items', () => {
    const tree = source();
    const document = goldenSource();
    const product = tree.dimensions.find((d) => d.code === 'PRODUCT');
    const root = product?.members.ids[0] as string;
    expect(resolveLegacyScope(document, root)).toMatchObject({ path: [] });
    const category = product?.members.ids[1] as string;
    const resolved = resolveLegacyScope(document, category);
    expect(resolved?.path).toHaveLength(1);
    const leaf = document.dimensions.find((d) => d.kind === 'standard' && d.code === 'PRODUCT');
    if (leaf?.kind !== 'standard') {
      throw new Error('no product dimension');
    }
    const item = leaf.mainItems.ids[0] as string;
    expect(resolveLegacyScope(document, item)).toEqual({
      dimensionId: leaf.id,
      path: [{ attributeId: leaf.mainItem.attributeId, valueId: item }],
    });
    expect(resolveLegacyScope(document, 'unknown')).toBeUndefined();
  });
});
