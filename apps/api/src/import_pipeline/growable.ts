/** A typed array that grows by doubling, for the per-line records of pass 1. */
export class GrowableArray<T extends Int32Array | Uint16Array> {
  private data: T;
  private used = 0;

  public constructor(private readonly make: (length: number) => T) {
    this.data = make(1024);
  }

  public get length(): number {
    return this.used;
  }

  public push(value: number): void {
    if (this.used === this.data.length) {
      const bigger = this.make(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.used] = value;
    this.used += 1;
  }

  public at(index: number): number {
    return this.data[index] as number;
  }

  /** The values as an array of exactly `length` entries (a view; do not push afterwards). */
  public finish(): T {
    return this.data.subarray(0, this.used) as T;
  }
}

/** One bit per cell. */
export class Bitmap {
  public readonly words: Uint32Array;

  public constructor(size: number) {
    this.words = new Uint32Array(Math.ceil(size / 32));
  }

  public set(index: number): void {
    this.words[index >>> 5] = (this.words[index >>> 5] as number) | (1 << (index & 31));
  }

  public has(index: number): boolean {
    return (((this.words[index >>> 5] as number) >>> (index & 31)) & 1) === 1;
  }
}
