import { Readable } from 'node:stream';
import type { ImportReport } from '../import';
import type { ImportJob, ImportJobs } from './import_job_repository';
import type { ImportObjectStore, PresignedUpload } from './object_store';

/** In-memory import jobs for tests that do not need a database. */
export class MemoryJobs implements ImportJobs {
  public readonly rows = new Map<string, ImportJob>();

  public create(input: Parameters<ImportJobs['create']>[0]): Promise<ImportJob> {
    const job: ImportJob = {
      id: input.id,
      type: input.type,
      s3Key: input.s3Key,
      params: input.params,
      status: 'pending',
      report: null,
      createdBy: input.createdBy,
      createdAt: new Date('2026-12-01T10:00:00Z'),
      startedAt: null,
      finishedAt: null,
    };
    this.rows.set(job.id, job);
    return Promise.resolve(job);
  }

  public get(id: string): Promise<ImportJob | undefined> {
    return Promise.resolve(this.rows.get(id));
  }

  public claim(id: string): Promise<ImportJob | undefined> {
    const job = this.rows.get(id);
    if (job?.status !== 'pending') {
      return Promise.resolve(undefined);
    }
    const running = { ...job, status: 'running' as const, startedAt: new Date() };
    this.rows.set(id, running);
    return Promise.resolve(running);
  }

  public fail(id: string, report: ImportReport): Promise<void> {
    const job = this.rows.get(id);
    if (job !== undefined) {
      this.rows.set(id, { ...job, status: 'failed', report, finishedAt: new Date() });
    }
    return Promise.resolve();
  }
}

/** An object store that keeps files in memory and records what was presigned. */
export class MemoryStore implements ImportObjectStore {
  public readonly files = new Map<string, string>();
  public readonly presigned: Array<{ key: string; sizeBytes: number }> = [];

  public presignUpload(key: string, sizeBytes: number): Promise<PresignedUpload> {
    this.presigned.push({ key, sizeBytes });
    return Promise.resolve({ url: `https://uploads.example.test/${key}`, expiresInSeconds: 900 });
  }

  public size(key: string): Promise<number | undefined> {
    const text = this.files.get(key);
    return Promise.resolve(text === undefined ? undefined : Buffer.byteLength(text));
  }

  public open(key: string): Promise<Readable> {
    const text = this.files.get(key);
    return text === undefined
      ? Promise.reject(new Error('missing'))
      : Promise.resolve(Readable.from([text]));
  }

  public openRange(key: string, start: number, end: number): Promise<Readable> {
    const text = this.files.get(key);
    return text === undefined
      ? Promise.reject(new Error('missing'))
      : Promise.resolve(Readable.from([Buffer.from(text).subarray(start, end)]));
  }
}
