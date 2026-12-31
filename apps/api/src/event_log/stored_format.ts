import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

/**
 * Format numbers of everything the app writes to the log and to S3
 * (design/storage-consistency-protocol.md §18.5). The new stores have no shared schema: every
 * log entry payload, base and model document is written whole by one version of the code, so a
 * format number on each object replaces database migrations.
 *
 * A reader accepts the current format and the one before it and refuses anything else. A new
 * format ships in two releases: the first reads both and still writes the old one, the second
 * writes the new one once the first is live everywhere. To start that, raise `CURRENT_FORMAT`
 * (the writer keeps using `WRITE_FORMAT` until the second release) and add a golden file for
 * the new format under `__fixtures__/`.
 */
export const CURRENT_FORMAT = 1;

/** The format this release writes. Equal to `CURRENT_FORMAT` except between the two releases. */
export const WRITE_FORMAT = 1;

/** Which formats a reader accepts: the current one and the one before it. */
export interface FormatPolicy {
  readonly current: number;
  /** Absent while no format precedes the current one. */
  readonly previous?: number;
}

export const DEFAULT_FORMAT_POLICY: FormatPolicy = { current: CURRENT_FORMAT };

/**
 * The format of a log entry body that is a delta carrying change summaries (tech spec D30,
 * `cube/cell_delta`). Format 1 entry bodies carry none.
 */
export const DELTA_SUMMARY_FORMAT = 2;

/**
 * What readers of log entry bodies accept: deltas with change summaries, and everything before.
 * This is the read half of the two-release step for `DELTA_SUMMARY_FORMAT`; the attribute edit
 * writer seals its deltas in that format once this release is live everywhere.
 */
export const ENTRY_FORMAT_POLICY: FormatPolicy = { current: DELTA_SUMMARY_FORMAT, previous: 1 };

/** The formats a policy accepts, oldest first. */
export function supportedFormats(policy: FormatPolicy = DEFAULT_FORMAT_POLICY): number[] {
  return policy.previous === undefined ? [policy.current] : [policy.previous, policy.current];
}

/** An object carries a format this release cannot read, or none at all. */
export class UnsupportedFormatError extends Error {
  public readonly found: number | undefined;
  public readonly supported: readonly number[];

  public constructor(what: string, found: number | undefined, supported: readonly number[]) {
    const list = supported.join(', ');
    super(
      found === undefined
        ? `${what} has no readable format number; this release reads format ${list}`
        : `${what} is in format ${String(found)}, which this release cannot read; it reads format ${list}`,
    );
    this.name = 'UnsupportedFormatError';
    this.found = found;
    this.supported = supported;
  }
}

/** Throws `UnsupportedFormatError` unless `format` is one the policy accepts. */
export function assertSupportedFormat(
  what: string,
  format: unknown,
  policy: FormatPolicy = DEFAULT_FORMAT_POLICY,
): number {
  const supported = supportedFormats(policy);
  if (typeof format !== 'number' || !Number.isInteger(format)) {
    throw new UnsupportedFormatError(what, undefined, supported);
  }
  if (!supported.includes(format)) {
    throw new UnsupportedFormatError(what, format, supported);
  }
  return format;
}

/**
 * Binary objects (entry payloads and bases) start with a 5 byte header: the magic "DPOB" and
 * the format as one unsigned byte, followed by the body the state machine produced.
 */
const MAGIC = Buffer.from('DPOB', 'ascii');
const HEADER_BYTES = MAGIC.length + 1;
const MAX_FORMAT = 255;

/** Prefixes `body` with the format header. */
export function sealBody(body: Uint8Array, format: number = WRITE_FORMAT): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(format) || format < 1 || format > MAX_FORMAT) {
    throw new RangeError(`format must be an integer from 1 to ${String(MAX_FORMAT)}`);
  }
  const sealed = new Uint8Array(HEADER_BYTES + body.byteLength);
  sealed.set(MAGIC, 0);
  sealed[MAGIC.length] = format;
  sealed.set(body, HEADER_BYTES);
  return sealed;
}

export interface OpenedBody {
  readonly format: number;
  readonly body: Uint8Array;
}

/**
 * Checks the header of a stored binary object and returns its body. `what` names the object in
 * the error ("delta payload of scenario s1 version 7").
 */
export function openBody(
  what: string,
  stored: Uint8Array,
  policy: FormatPolicy = DEFAULT_FORMAT_POLICY,
): OpenedBody {
  const supported = supportedFormats(policy);
  if (
    stored.byteLength < HEADER_BYTES ||
    !MAGIC.equals(Buffer.from(stored.buffer, stored.byteOffset, MAGIC.length))
  ) {
    throw new UnsupportedFormatError(what, undefined, supported);
  }
  const format = assertSupportedFormat(what, stored[MAGIC.length], policy);
  return { format, body: stored.subarray(HEADER_BYTES) };
}

/** A model document: the JSON object of design §13.2, with its format number. */
export interface ModelDocumentEnvelope {
  readonly format: number;
  readonly [field: string]: unknown;
}

/** Serialises a model document as gzip-compressed JSON (`models/<writeId>.json.gz`). */
export async function encodeModelDocument(
  document: Readonly<Record<string, unknown>>,
  format: number = WRITE_FORMAT,
): Promise<Uint8Array> {
  if ('format' in document) {
    throw new RangeError('a model document gets its format number from the encoder');
  }
  return gzipAsync(Buffer.from(JSON.stringify({ format, ...document }), 'utf8'));
}

/** Reads a model document, refusing a format the policy does not accept. */
export async function decodeModelDocument(
  what: string,
  stored: Uint8Array,
  policy: FormatPolicy = DEFAULT_FORMAT_POLICY,
): Promise<ModelDocumentEnvelope> {
  const supported = supportedFormats(policy);
  let parsed: unknown;
  try {
    parsed = JSON.parse((await gunzipAsync(stored)).toString('utf8'));
  } catch {
    throw new UnsupportedFormatError(what, undefined, supported);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UnsupportedFormatError(what, undefined, supported);
  }
  const document = parsed as Record<string, unknown>;
  const format = assertSupportedFormat(what, document['format'], policy);
  return { ...document, format };
}
