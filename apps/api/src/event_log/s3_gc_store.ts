import {
  DeleteObjectCommand,
  GetObjectTaggingCommand,
  ListObjectsV2Command,
  PutObjectTaggingCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { GcBlobStore, StoredObject } from './blob_gc';
import { S3BlobStore } from './s3_blob_store';

/** The tag that records when an object stopped being referenced (design §7.2). */
export const RETIRED_AT_TAG = 'retired-at';

/** The subset of the S3 client the collector uses, so tests can supply a fake. */
export interface S3GcClient {
  send(command: unknown): Promise<unknown>;
}

/**
 * The data bucket as the garbage collector sees it. It is the only code that deletes: the app
 * functions use `S3BlobStore`, which has no delete, and their roles have no `s3:DeleteObject`.
 * The bucket is versioned, so a delete only adds a delete marker and can be undone for a week.
 */
export class S3GcBlobStore extends S3BlobStore implements GcBlobStore {
  public constructor(
    private readonly bucketName: string,
    private readonly s3: S3GcClient = new S3Client({}),
  ) {
    super(bucketName, s3 as S3Client);
  }

  public async list(prefix: string): Promise<StoredObject[]> {
    const objects: StoredObject[] = [];
    let token: string | undefined;
    do {
      const page = (await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
      )) as {
        Contents?: Array<{ Key?: string; LastModified?: Date }>;
        NextContinuationToken?: string;
      };
      for (const item of page.Contents ?? []) {
        if (item.Key !== undefined && item.LastModified !== undefined) {
          objects.push({ key: item.Key, lastModified: item.LastModified.getTime() });
        }
      }
      token = page.NextContinuationToken;
    } while (token !== undefined);
    return objects;
  }

  public async retiredAt(key: string): Promise<number | undefined> {
    const tags = (await this.s3.send(
      new GetObjectTaggingCommand({ Bucket: this.bucketName, Key: key }),
    )) as { TagSet?: Array<{ Key?: string; Value?: string }> };
    const value = tags.TagSet?.find((tag) => tag.Key === RETIRED_AT_TAG)?.Value;
    const at = value === undefined ? undefined : Number(value);
    return at === undefined || !Number.isFinite(at) ? undefined : at;
  }

  public async retire(key: string, at: number): Promise<void> {
    await this.s3.send(
      new PutObjectTaggingCommand({
        Bucket: this.bucketName,
        Key: key,
        Tagging: { TagSet: [{ Key: RETIRED_AT_TAG, Value: String(at) }] },
      }),
    );
  }

  public async unretire(key: string): Promise<void> {
    // Only the retired-at tag is ever set on a blob, so replacing the tag set with none removes it.
    await this.s3.send(
      new PutObjectTaggingCommand({
        Bucket: this.bucketName,
        Key: key,
        Tagging: { TagSet: [] },
      }),
    );
  }

  public async delete(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucketName, Key: key }));
  }
}
