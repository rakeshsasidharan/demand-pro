import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { BlobStore } from './log_store';

/** The subset of the S3 client the store uses, so tests can supply a fake or a local server. */
export interface S3BlobClient {
  send(command: GetObjectCommand | PutObjectCommand | HeadObjectCommand): Promise<unknown>;
}

/** Blob keys: `/`-separated parts of letters, digits, dot, dash and underscore. */
const KEY = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

function assertKey(key: string): void {
  if (!KEY.test(key) || key.split('/').some((part) => part === '.' || part === '..')) {
    throw new RangeError(`"${key}" is not a valid blob key`);
  }
}

function failure(error: unknown): { name: string; status: number | undefined } {
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return { name: value.name ?? '', status: value.$metadata?.httpStatusCode };
}

/**
 * Key of a model document: the whole planning model of one model version, gzip-compressed JSON.
 * `writeId` must be fresh for every write, like the keys of deltas and bases.
 */
export function modelBlobKey(writeId: string): string {
  return `models/${writeId}.json.gz`;
}

/**
 * The production `BlobStore` over S3 (design/storage-consistency-protocol.md §2): deltas, bases
 * and model documents, each under a key no other write uses.
 *
 * It only reads and creates objects. It has no delete, and the app functions' role has no
 * `s3:DeleteObject` (§7.2): garbage collection is the one function allowed to delete.
 */
export class S3BlobStore implements BlobStore {
  public constructor(
    private readonly bucket: string,
    private readonly client: S3BlobClient = new S3Client({}),
  ) {}

  /** Whether the key exists, without reading the object (a base can be hundreds of MB). */
  public async exists(key: string): Promise<boolean> {
    assertKey(key);
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch (error) {
      const { name, status } = failure(error);
      if (name === 'NotFound' || name === 'NoSuchKey' || status === 404) {
        return false;
      }
      throw error;
    }
  }

  /** The object, or undefined when the key does not exist. */
  public async get(key: string): Promise<Uint8Array | undefined> {
    assertKey(key);
    try {
      const response = (await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      )) as { Body?: { transformToByteArray(): Promise<Uint8Array> } };
      return response.Body === undefined ? undefined : await response.Body.transformToByteArray();
    } catch (error) {
      const { name, status } = failure(error);
      if (name === 'NoSuchKey' || status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * Creates the object with `If-None-Match: *`. False when the key is taken: since every key is
   * unique to one write, that means an earlier try of this same write landed (an SDK retry
   * after a lost response), and the caller treats it as done.
   */
  public async putIfAbsent(key: string, body: Uint8Array): Promise<boolean> {
    assertKey(key);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: 'application/octet-stream',
          IfNoneMatch: '*',
        }),
      );
      return true;
    } catch (error) {
      const { name, status } = failure(error);
      // 412: the key exists. 409: another conditional write on the key is in flight.
      if (
        name === 'PreconditionFailed' ||
        name === 'ConditionalRequestConflict' ||
        status === 412 ||
        status === 409
      ) {
        return false;
      }
      throw error;
    }
  }
}
