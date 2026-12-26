import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { BlobStore } from './log_store';

const KEY = /^[A-Za-z0-9][A-Za-z0-9._/=-]*$/;

/**
 * The blob store over a directory, for tests and local tools: a blob is written once, atomically
 * (a hard link of a finished temporary file), and a second write of the key reports false, as
 * S3 does with `If-None-Match: *`.
 */
export class LocalDiskBlobStore implements BlobStore {
  private readonly root: string;

  public constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    if (!KEY.test(key) || key.split('/').some((part) => part === '.' || part === '..')) {
      throw new RangeError(`"${key}" is not a valid blob key`);
    }
    const full = resolve(this.root, ...key.split('/'));
    if (!full.startsWith(this.root + sep)) {
      throw new RangeError(`"${key}" escapes the blob directory`);
    }
    return full;
  }

  public async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.path(key)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public async putIfAbsent(key: string, body: Uint8Array): Promise<boolean> {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true });
    const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
    await writeFile(temporary, body);
    try {
      await link(temporary, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw error;
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
