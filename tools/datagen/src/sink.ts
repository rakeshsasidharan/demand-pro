import { createHash } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Where generated files go. Chunks of one file arrive in order. */
export interface FixtureSink {
  write(file: string, chunk: string): Promise<void>;
  /** Called once per file after its last chunk. */
  end(file: string): Promise<void>;
}

/** Keeps files in memory. Used by the tests and for small fixtures. */
export class MemorySink implements FixtureSink {
  public readonly files = new Map<string, string[]>();

  public write(file: string, chunk: string): Promise<void> {
    const chunks = this.files.get(file) ?? [];
    chunks.push(chunk);
    this.files.set(file, chunks);
    return Promise.resolve();
  }

  public end(file: string): Promise<void> {
    if (!this.files.has(file)) {
      this.files.set(file, []);
    }
    return Promise.resolve();
  }

  public text(file: string): string {
    const chunks = this.files.get(file);
    if (chunks === undefined) {
      throw new Error(`no such file: ${file}`);
    }
    return chunks.join('');
  }

  public sha256(file: string): string {
    return createHash('sha256').update(this.text(file)).digest('hex');
  }
}

/** Streams files into a directory, honouring back-pressure so 1 GB fixtures stay cheap. */
export class DirectorySink implements FixtureSink {
  private readonly streams = new Map<string, WriteStream>();

  public constructor(private readonly directory: string) {}

  private async stream(file: string): Promise<WriteStream> {
    let stream = this.streams.get(file);
    if (stream === undefined) {
      await mkdir(this.directory, { recursive: true });
      stream = createWriteStream(join(this.directory, file), { encoding: 'utf8' });
      this.streams.set(file, stream);
    }
    return stream;
  }

  public async write(file: string, chunk: string): Promise<void> {
    const stream = await this.stream(file);
    if (!stream.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => reject(error);
        stream.once('error', onError);
        stream.once('drain', () => {
          stream.off('error', onError);
          resolve();
        });
      });
    }
  }

  public async end(file: string): Promise<void> {
    const stream = await this.stream(file);
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.end(() => resolve());
    });
    this.streams.delete(file);
  }
}

/** Buffers small writes into large chunks and tracks the row count, size and hash of a file. */
export class FileWriter {
  private buffer: string[] = [];
  private bufferLength = 0;
  private readonly hash = createHash('sha256');
  public rows = 0;
  public bytes = 0;

  public constructor(
    private readonly sink: FixtureSink,
    public readonly name: string,
    private readonly flushAt = 256 * 1024,
  ) {}

  /** Writes one line (without its terminator). The header counts as a line but not as a row. */
  public async line(text: string, isHeader = false): Promise<void> {
    const line = `${text}\n`;
    this.buffer.push(line);
    this.bufferLength += line.length;
    if (!isHeader) {
      this.rows += 1;
    }
    if (this.bufferLength >= this.flushAt) {
      await this.flush();
    }
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0) {
      return;
    }
    const chunk = this.buffer.join('');
    this.buffer = [];
    this.bufferLength = 0;
    this.hash.update(chunk);
    this.bytes += Buffer.byteLength(chunk);
    await this.sink.write(this.name, chunk);
  }

  public async close(): Promise<{ name: string; rows: number; bytes: number; sha256: string }> {
    await this.flush();
    await this.sink.end(this.name);
    return { name: this.name, rows: this.rows, bytes: this.bytes, sha256: this.hash.digest('hex') };
  }
}
