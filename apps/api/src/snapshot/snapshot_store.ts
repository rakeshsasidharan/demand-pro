import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile, link } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

export interface StoredObject {
  readonly body: Buffer;
  /** Opaque version tag, to pass back as `ifMatch`. */
  readonly etag: string;
}

export interface PutOptions {
  /** Only write when no object exists under the key (S3 `If-None-Match: *`). */
  readonly ifAbsent?: boolean;
  /** Only write when the object still has this tag (S3 `If-Match`). */
  readonly ifMatch?: string;
  readonly contentType?: string;
}

/**
 * Where snapshots and snapshot requests live: S3 in AWS and a directory in development
 * (tech spec §15.2). Keys are `/`-separated and never leave the store's root.
 */
export interface SnapshotStore {
  get(key: string): Promise<StoredObject | undefined>;
  /** Returns false when a precondition failed, and the object was left alone. */
  put(key: string, body: Buffer | string, options?: PutOptions): Promise<boolean>;
}

const KEY = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

function assertKey(key: string): void {
  if (!KEY.test(key) || key.split('/').some((part) => part === '.' || part === '..')) {
    throw new RangeError(`"${key}" is not a valid snapshot key`);
  }
}

function errorStatus(error: unknown): { name: string; status: number | undefined } {
  const value = error as { name?: string; $metadata?: { httpStatusCode?: number } };
  return { name: value.name ?? '', status: value.$metadata?.httpStatusCode };
}

/** The subset of the S3 client the store uses, so tests can supply a fake. */
export interface S3Like {
  send(command: GetObjectCommand | PutObjectCommand): Promise<unknown>;
}

export class S3SnapshotStore implements SnapshotStore {
  public constructor(
    private readonly bucket: string,
    private readonly client: S3Like = new S3Client({}),
  ) {}

  public async get(key: string): Promise<StoredObject | undefined> {
    assertKey(key);
    try {
      const response = (await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      )) as {
        Body?: { transformToByteArray(): Promise<Uint8Array> };
        ETag?: string;
      };
      if (response.Body === undefined) {
        return undefined;
      }
      return {
        body: Buffer.from(await response.Body.transformToByteArray()),
        etag: response.ETag ?? '',
      };
    } catch (error) {
      const { name, status } = errorStatus(error);
      if (name === 'NoSuchKey' || status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  public async put(key: string, body: Buffer | string, options: PutOptions = {}): Promise<boolean> {
    assertKey(key);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ...(options.contentType === undefined ? {} : { ContentType: options.contentType }),
          ...(options.ifAbsent === true ? { IfNoneMatch: '*' } : {}),
          ...(options.ifMatch === undefined ? {} : { IfMatch: options.ifMatch }),
        }),
      );
      return true;
    } catch (error) {
      const { name, status } = errorStatus(error);
      // 412: the condition failed. 409: another conditional write on the key is in flight.
      if (name === 'PreconditionFailed' || name === 'ConditionalRequestConflict') {
        return false;
      }
      if (status === 412 || status === 409) {
        return false;
      }
      throw error;
    }
  }
}

/**
 * Development store on the local disk. `ifAbsent` is atomic (a hard link never replaces an
 * existing file); `ifMatch` is a read-compare-rename, which is enough for one dev process.
 */
export class LocalDiskSnapshotStore implements SnapshotStore {
  private readonly root: string;

  public constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    assertKey(key);
    const full = resolve(this.root, ...key.split('/'));
    if (!full.startsWith(this.root + sep)) {
      throw new RangeError(`"${key}" escapes the snapshot directory`);
    }
    return full;
  }

  public async get(key: string): Promise<StoredObject | undefined> {
    try {
      const body = await readFile(this.path(key));
      return { body, etag: createHash('sha256').update(body).digest('hex') };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public async put(key: string, body: Buffer | string, options: PutOptions = {}): Promise<boolean> {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true });
    const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
    await writeFile(temporary, body);
    try {
      if (options.ifAbsent === true) {
        try {
          await link(temporary, target);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
          }
          throw error;
        }
      }
      if (options.ifMatch !== undefined) {
        const current = await this.get(key);
        if (current?.etag !== options.ifMatch) {
          return false;
        }
      }
      await rename(temporary, target);
      return true;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

/**
 * A store that keeps everything in memory, with the conditional-write behaviour of S3. For
 * tests and for apps that are built without a store: nothing survives the process.
 */
export class InMemorySnapshotStore implements SnapshotStore {
  private readonly objects = new Map<string, { body: Buffer; etag: string }>();
  private counter = 0;

  public get(key: string): Promise<StoredObject | undefined> {
    assertKey(key);
    const found = this.objects.get(key);
    return Promise.resolve(found === undefined ? undefined : { ...found });
  }

  public put(key: string, body: Buffer | string, options: PutOptions = {}): Promise<boolean> {
    assertKey(key);
    const current = this.objects.get(key);
    if (options.ifAbsent === true && current !== undefined) {
      return Promise.resolve(false);
    }
    if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) {
      return Promise.resolve(false);
    }
    this.counter += 1;
    this.objects.set(key, {
      body: Buffer.isBuffer(body) ? body : Buffer.from(body),
      etag: `"${this.counter}"`,
    });
    return Promise.resolve(true);
  }
}

/**
 * Picks the store from the environment: `SNAPSHOTS_BUCKET` (set by the CDK) means S3,
 * otherwise `SNAPSHOT_DIR` (default `.local/snapshots`) is used for development.
 */
export function createSnapshotStore(env: NodeJS.ProcessEnv = process.env): SnapshotStore {
  const bucket = env['SNAPSHOTS_BUCKET'];
  if (bucket !== undefined && bucket !== '') {
    const config: S3ClientConfig = {};
    return new S3SnapshotStore(bucket, new S3Client(config));
  }
  if (env['NODE_ENV'] === 'production') {
    throw new Error('SNAPSHOTS_BUCKET is required in production');
  }
  const directory = env['SNAPSHOT_DIR'];
  return new LocalDiskSnapshotStore(
    directory !== undefined && directory !== '' ? directory : '.local/snapshots',
  );
}
