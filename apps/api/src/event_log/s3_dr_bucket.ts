import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { BlobStore } from './log_store';
import type { DrBucket } from './dr_bundle';
import { S3BlobStore } from './s3_blob_store';

/** The subset of the S3 client the DR bucket uses, so tests can supply a fake. */
export interface S3DrClient {
  send(command: unknown): Promise<unknown>;
}

const DELETE_BATCH = 1000;

/**
 * The DR bucket in us-east-1. `client` must be a client of that region. Blobs are copied
 * server-side from the data bucket (`sourceBucket`), so nothing passes through the Lambda.
 */
export class S3DrBucket extends S3BlobStore implements DrBucket {
  public constructor(
    private readonly drBucket: string,
    private readonly sourceBucket: string,
    private readonly s3: S3DrClient = new S3Client({ region: 'us-east-1' }),
  ) {
    super(drBucket, s3 as S3Client);
  }

  public async copyFrom(_source: BlobStore, key: string): Promise<boolean> {
    try {
      await this.s3.send(
        new CopyObjectCommand({
          Bucket: this.drBucket,
          Key: key,
          CopySource: `${this.sourceBucket}/${key}`,
        }),
      );
      return true;
    } catch (error) {
      const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (value.name === 'NoSuchKey' || value.$metadata?.httpStatusCode === 404) {
        return false;
      }
      throw error;
    }
  }

  public async put(key: string, body: Uint8Array): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.drBucket,
        Key: key,
        Body: body,
        ContentType: 'application/json',
      }),
    );
  }

  public async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = (await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.drBucket,
          Prefix: prefix,
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
      )) as { Contents?: Array<{ Key?: string }>; NextContinuationToken?: string };
      for (const item of page.Contents ?? []) {
        if (item.Key !== undefined) {
          keys.push(item.Key);
        }
      }
      token = page.NextContinuationToken;
    } while (token !== undefined);
    return keys;
  }

  public async delete(keys: readonly string[]): Promise<void> {
    for (let from = 0; from < keys.length; from += DELETE_BATCH) {
      await this.s3.send(
        new DeleteObjectsCommand({
          Bucket: this.drBucket,
          Delete: { Objects: keys.slice(from, from + DELETE_BATCH).map((Key) => ({ Key })) },
        }),
      );
    }
  }
}
