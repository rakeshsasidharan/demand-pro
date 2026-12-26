import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Readable } from 'node:stream';
import {
  UPLOAD_URL_EXPIRY_SECONDS,
  type ImportObjectStore,
  type PresignedUpload,
} from './object_store';

/**
 * The imports bucket. Presigned URLs are signed locally with the function's credentials, so an
 * in-VPC Lambda needs no network call to create them (tech spec §15.1).
 */
export class S3ImportObjectStore implements ImportObjectStore {
  public constructor(
    private readonly bucket: string,
    private readonly client: S3Client = new S3Client({}),
  ) {}

  public async presignUpload(key: string, sizeBytes: number): Promise<PresignedUpload> {
    const url = await getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: 'text/csv',
        // Signing the length means S3 rejects a body that is not the size announced.
        ContentLength: sizeBytes,
      }),
      {
        expiresIn: UPLOAD_URL_EXPIRY_SECONDS,
        signableHeaders: new Set(['content-length', 'content-type']),
      },
    );
    return { url, expiresInSeconds: UPLOAD_URL_EXPIRY_SECONDS };
  }

  public async size(key: string): Promise<number | undefined> {
    try {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return head.ContentLength;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'NotFound' || name === 'NoSuchKey') {
        return undefined;
      }
      throw error;
    }
  }

  /** Streams the object; it is never loaded into memory (tech spec §15.2). */
  public async open(key: string): Promise<Readable> {
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );
    if (!(response.Body instanceof Readable)) {
      throw new Error(`Object "${key}" has no readable body`);
    }
    response.Body.setEncoding('utf8');
    return response.Body;
  }

  /** A ranged `GET` of `[start, end)`; the bytes stay raw, so offsets mean bytes. */
  public async openRange(key: string, start: number, end: number): Promise<Readable> {
    if (end <= start) {
      return Readable.from([]);
    }
    const response = await this.client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=${start}-${end - 1}` }),
    );
    if (!(response.Body instanceof Readable)) {
      throw new Error(`Object "${key}" has no readable body`);
    }
    return response.Body;
  }
}
