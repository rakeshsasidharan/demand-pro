import { describe, expect, it } from 'vitest';
import { hashString, Rng, streamFor } from './prng';

describe('hashString', () => {
  it('is stable across runs and platforms', () => {
    expect(hashString('')).toBe(0x811c9dc5);
    expect(hashString('a')).toBe(0xe40c292c);
    expect(hashString('demandpro')).toBe(hashString('demandpro'));
    expect(hashString('demandpro')).not.toBe(hashString('demandpro '));
  });
});

describe('Rng', () => {
  it('produces the same sequence for the same seed', () => {
    const a = new Rng(42);
    const b = new Rng(42);
    expect(Array.from({ length: 50 }, () => a.next())).toEqual(
      Array.from({ length: 50 }, () => b.next()),
    );
  });

  it('is pinned to known values, so a change in the generator is noticed', () => {
    const rng = new Rng(1);
    expect([rng.next(), rng.next(), rng.next()].map((value) => value.toFixed(6))).toEqual([
      '0.627074',
      '0.002736',
      '0.527447',
    ]);
  });

  it('differs between seeds', () => {
    expect(new Rng(1).next()).not.toBe(new Rng(2).next());
  });

  it('stays inside its ranges', () => {
    const rng = new Rng(7);
    for (let i = 0; i < 5000; i += 1) {
      const unit = rng.next();
      expect(unit).toBeGreaterThanOrEqual(0);
      expect(unit).toBeLessThan(1);
      const between = rng.between(10, 20);
      expect(between).toBeGreaterThanOrEqual(10);
      expect(between).toBeLessThan(20);
      const whole = rng.int(3, 5);
      expect([3, 4, 5]).toContain(whole);
    }
  });

  it('reaches every integer in a range', () => {
    const rng = new Rng(9);
    const seen = new Set(Array.from({ length: 500 }, () => rng.int(1, 4)));
    expect([...seen].sort()).toEqual([1, 2, 3, 4]);
  });

  it('has a roughly standard normal gaussian', () => {
    const rng = new Rng(11);
    const values = Array.from({ length: 20000 }, () => rng.gaussian());
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    expect(Math.abs(mean)).toBeLessThan(0.05);
    expect(variance).toBeGreaterThan(0.9);
    expect(variance).toBeLessThan(1.1);
  });
});

describe('streamFor', () => {
  it('gives the same stream for the same seed and labels', () => {
    expect(streamFor(5, 'values', 'DEMAND', 3).next()).toBe(
      streamFor(5, 'values', 'DEMAND', 3).next(),
    );
  });

  it('gives independent streams for different labels or seeds', () => {
    const first = streamFor(5, 'values', 'DEMAND', 3).next();
    expect(streamFor(5, 'values', 'DEMAND', 4).next()).not.toBe(first);
    expect(streamFor(5, 'values', 'PRICING', 3).next()).not.toBe(first);
    expect(streamFor(6, 'values', 'DEMAND', 3).next()).not.toBe(first);
  });

  it('does not let drawing from one stream change another', () => {
    const before = streamFor(5, 'b').next();
    const a = streamFor(5, 'a');
    for (let i = 0; i < 100; i += 1) a.next();
    expect(streamFor(5, 'b').next()).toBe(before);
  });
});
