import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { budgetOf } from './budgets';

/** One measurement of one budget. */
export interface BenchResult {
  readonly id: string;
  readonly value: number;
  /** What was measured: fixture size, sample count, anything the report should say. */
  readonly note: string;
  readonly measuredAt: string;
}

/** Where results are collected: one JSON object per line. Override with DEMANDPRO_BENCH_OUT. */
export function resultsPath(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env['DEMANDPRO_BENCH_OUT'];
  if (configured !== undefined && configured !== '') {
    return resolve(configured);
  }
  return resolve(findRepoRoot(), 'bench-results', 'results.jsonl');
}

function findRepoRoot(start: string = process.cwd()): string {
  let directory = resolve(start);
  for (;;) {
    if (existsSync(resolve(directory, 'pnpm-workspace.yaml'))) {
      return directory;
    }
    const parent = dirname(directory);
    if (parent === directory) {
      return resolve(start);
    }
    directory = parent;
  }
}

/** The p95 of the samples (nearest rank). */
export function percentile95(samples: readonly number[]): number {
  if (samples.length === 0) {
    throw new RangeError('percentile95 needs at least one sample');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

export function median(samples: readonly number[]): number {
  if (samples.length === 0) {
    throw new RangeError('median needs at least one sample');
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] as number;
}

/** Appends a result for a budget in `budgets.ts`. Throws for an id that has no budget. */
export function recordResult(id: string, value: number, note: string, path = resultsPath()): void {
  if (budgetOf(id) === undefined) {
    throw new RangeError(`"${id}" is not a budget of tech spec section 12`);
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`result for "${id}" must be a non-negative number, got ${value}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  const result: BenchResult = { id, value, note, measuredAt: new Date().toISOString() };
  appendFileSync(path, `${JSON.stringify(result)}\n`);
}

/**
 * Reads a results file. Benchmarks that measure the same budget at different scales both
 * record it, so the worst (largest) value of an id is the one reported. A missing file means no
 * results.
 */
export function readResults(path = resultsPath()): Map<string, BenchResult> {
  const results = new Map<string, BenchResult>();
  if (!existsSync(path)) {
    return results;
  }
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const parsed = JSON.parse(line) as BenchResult;
    const existing = results.get(parsed.id);
    if (existing === undefined || parsed.value >= existing.value) {
      results.set(parsed.id, parsed);
    }
  }
  return results;
}
