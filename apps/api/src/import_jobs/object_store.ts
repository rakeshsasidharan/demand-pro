import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** Largest file the upload endpoint accepts (tech spec §8.1): 500 MiB. */
export const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
/** How long a presigned upload URL works (tech spec §8.1). */
export const UPLOAD_URL_EXPIRY_SECONDS = 15 * 60;
export const IMPORTS_PREFIX = 'imports/';

export interface PresignedUpload {
  readonly url: string;
  readonly expiresInSeconds: number;
}

/** Where uploaded import files live: the private imports bucket in AWS, a folder locally. */
export interface ImportObjectStore {
  /** A URL the browser can PUT exactly `sizeBytes` bytes to for `UPLOAD_URL_EXPIRY_SECONDS`. */
  presignUpload(key: string, sizeBytes: number): Promise<PresignedUpload>;
  /** The size of the stored object, or undefined when nothing was uploaded there. */
  size(key: string): Promise<number | undefined>;
  open(key: string): Promise<Readable>;
  /**
   * The bytes `[start, end)` of the object as raw buffers (a ranged `GET` in S3). The import
   * pipeline reads files by byte range, so a scenario's lines can be read again without the rest.
   */
  openRange(key: string, start: number, end: number): Promise<Readable>;
}

export function importObjectKey(jobId: string, fileName: string): string {
  return `${IMPORTS_PREFIX}${jobId}/${fileName}`;
}

/** Stores files under a directory and hands out the local API upload endpoint as the "URL". */
export class LocalDiskObjectStore implements ImportObjectStore {
  public constructor(
    private readonly directory: string,
    /** Maps a key to the API path the browser uploads to. */
    private readonly uploadPath: (key: string) => string,
  ) {}

  public presignUpload(key: string): Promise<PresignedUpload> {
    return Promise.resolve({
      url: this.uploadPath(key),
      expiresInSeconds: UPLOAD_URL_EXPIRY_SECONDS,
    });
  }

  public async size(key: string): Promise<number | undefined> {
    try {
      return (await stat(this.pathFor(key))).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public open(key: string): Promise<Readable> {
    return Promise.resolve(createReadStream(this.pathFor(key), { encoding: 'utf8' }));
  }

  public openRange(key: string, start: number, end: number): Promise<Readable> {
    if (end <= start) {
      return Promise.resolve(Readable.from([]));
    }
    return Promise.resolve(createReadStream(this.pathFor(key), { start, end: end - 1 }));
  }

  /**
   * Writes an upload to disk, refusing more than `maxBytes`. The partial file is removed when
   * the stream fails or is too long.
   */
  public async write(key: string, body: Readable, maxBytes: number): Promise<number> {
    const path = this.pathFor(key);
    await mkdir(dirname(path), { recursive: true });
    let received = 0;
    const limited = async function* (): AsyncGenerator<Buffer> {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        received += chunk.length;
        if (received > maxBytes) {
          throw new UploadTooLargeError(maxBytes);
        }
        yield chunk;
      }
    };
    try {
      await pipeline(Readable.from(limited()), createWriteStream(path));
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return received;
  }

  private pathFor(key: string): string {
    const root = resolve(this.directory);
    const path = resolve(join(root, key));
    if (!path.startsWith(root + sep)) {
      throw new Error(`Object key "${key}" is outside the import directory`);
    }
    return path;
  }
}

export class UploadTooLargeError extends Error {
  public constructor(public readonly maxBytes: number) {
    super(`The upload is larger than the ${maxBytes} bytes that was announced`);
    this.name = 'UploadTooLargeError';
  }
}
