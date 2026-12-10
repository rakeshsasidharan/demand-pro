/**
 * Seeded pseudo-random numbers. Everything the generator draws comes from here, never from
 * Math.random or the clock, so one seed always produces byte-identical output.
 */

/** 32-bit FNV-1a hash of a string. */
export function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Mulberry32: small, fast, and good enough for synthetic planning data. */
export class Rng {
  private state: number;

  public constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Uniform in [0, 1). */
  public next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform in [min, max). */
  public between(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  /** Uniform integer in [min, max], both inclusive. */
  public int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** Roughly normal with mean 0 and standard deviation 1 (sum of uniforms). */
  public gaussian(): number {
    return (this.next() + this.next() + this.next() + this.next() - 2) * Math.sqrt(3);
  }
}

/**
 * An independent stream per purpose, derived from the seed and a label path. Streams do not
 * share state, so adding a measure or changing one dimension never shifts the numbers drawn
 * for anything else.
 */
export function streamFor(seed: number, ...labels: ReadonlyArray<string | number>): Rng {
  return new Rng(hashString(`${seed}:${labels.join(':')}`));
}
