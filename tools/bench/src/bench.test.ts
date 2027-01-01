import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUDGETS, formatValue, MIB } from './budgets';
import { evaluate, failures, REGRESSION_FACTOR } from './compare';
import { renderReport } from './report';
import { median, percentile95, readResults, recordResult, resultsPath } from './results';

const directories: string[] = [];
function tempFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'bench-'));
  directories.push(directory);
  return join(directory, 'nested', 'results.jsonl');
}
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('budgets', () => {
  it('has one entry for each row of tech spec section 12, with unique ids', () => {
    expect(BUDGETS).toHaveLength(13);
    expect(new Set(BUDGETS.map((budget) => budget.id)).size).toBe(BUDGETS.length);
  });

  it('formats values with their unit', () => {
    expect(formatValue(2 * MIB, 'bytes')).toBe('2.00 MiB');
    expect(formatValue(2048, 'bytes')).toBe('2.0 KiB');
    expect(formatValue(75, 'ms')).toBe('75 ms');
    expect(formatValue(1.234, 'ms')).toBe('1.23 ms');
    expect(formatValue(1.5, 's')).toBe('1.50 s');
  });
});

describe('results', () => {
  it('computes the p95 and the median', () => {
    const samples = Array.from({ length: 20 }, (_, index) => index + 1);
    expect(percentile95(samples)).toBe(19);
    expect(percentile95([5])).toBe(5);
    expect(median([3, 1, 2])).toBe(2);
    expect(() => percentile95([])).toThrow(RangeError);
    expect(() => median([])).toThrow(RangeError);
  });

  it('records results and the worst result of an id wins', () => {
    const path = tempFile();
    recordResult('leaf_edit_p95', 120, 'first', path);
    recordResult('leaf_edit_p95', 90, 'second', path);
    expect(readResults(path).get('leaf_edit_p95')?.value).toBe(120);
    recordResult('leaf_edit_p95', 130, 'third', path);
    expect(readResults(path).get('leaf_edit_p95')?.note).toBe('third');
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(3);
  });

  it('rejects unknown budgets and invalid values', () => {
    const path = tempFile();
    expect(() => recordResult('nope', 1, '', path)).toThrow(/not a budget/);
    expect(() => recordResult('leaf_edit_p95', -1, '', path)).toThrow(/non-negative/);
    expect(() => recordResult('leaf_edit_p95', Number.NaN, '', path)).toThrow(/non-negative/);
  });

  it('reads no results from a missing file', () => {
    expect(readResults(join(tmpdir(), 'bench-does-not-exist.jsonl')).size).toBe(0);
  });

  it('uses DEMANDPRO_BENCH_OUT when set', () => {
    expect(resultsPath({ DEMANDPRO_BENCH_OUT: '/tmp/x/out.jsonl' })).toBe('/tmp/x/out.jsonl');
    expect(resultsPath({})).toMatch(/bench-results[\\/]results\.jsonl$/);
  });
});

describe('evaluate', () => {
  const at = (id: string, value: number) => {
    const path = tempFile();
    recordResult(id, value, 'note', path);
    return readResults(path);
  };

  it('marks a result within budget as met', () => {
    const finding = evaluate(at('leaf_edit_p95', 100)).find((f) => f.budget.id === 'leaf_edit_p95');
    expect(finding?.verdict).toBe('met');
  });

  it('marks a result over budget', () => {
    const finding = evaluate(at('leaf_edit_p95', 301)).find((f) => f.budget.id === 'leaf_edit_p95');
    expect(finding?.verdict).toBe('over_budget');
  });

  it('flags a regression beyond the factor, but not noise or small changes', () => {
    const baseline = { leaf_edit_p95: 100, cells_query_cached_p95: 2 };
    const regressed = evaluate(at('leaf_edit_p95', 100 * REGRESSION_FACTOR + 1), baseline);
    expect(regressed.find((f) => f.budget.id === 'leaf_edit_p95')?.verdict).toBe('regressed');
    const slightly = evaluate(at('leaf_edit_p95', 120), baseline);
    expect(slightly.find((f) => f.budget.id === 'leaf_edit_p95')?.verdict).toBe('met');
    // 2 ms to 4 ms doubles, but is below the noise floor.
    const noise = evaluate(at('cells_query_cached_p95', 4), baseline);
    expect(noise.find((f) => f.budget.id === 'cells_query_cached_p95')?.verdict).toBe('met');
  });

  it('separates not measured from not measurable', () => {
    const unmeasurable = {
      id: 'deployed_only',
      label: 'A budget that only exists in a deployed environment',
      limit: 1000,
      unit: 'ms',
      source: 'server',
      notMeasurable: 'Needs a deployed environment.',
    } as const;
    const findings = evaluate(new Map(), {}, [...BUDGETS, unmeasurable]);
    expect(findings.find((f) => f.budget.id === 'leaf_edit_p95')?.verdict).toBe('not_measured');
    expect(findings.find((f) => f.budget.id === 'deployed_only')?.verdict).toBe('not_measurable');
  });

  it('measures every budget of tech spec section 12 in CI', () => {
    expect(BUDGETS.filter((budget) => budget.notMeasurable !== undefined)).toEqual([]);
  });

  it('fails the job on budget or regression, and on gaps only when all are required', () => {
    const findings = evaluate(at('leaf_edit_p95', 301));
    expect(failures(findings, false).map((f) => f.budget.id)).toEqual(['leaf_edit_p95']);
    const gaps = failures(evaluate(at('leaf_edit_p95', 10)), true).map((f) => f.budget.id);
    expect(gaps).toContain('idle_resume');
    expect(gaps).toContain('cold_start');
    expect(failures(evaluate(at('leaf_edit_p95', 10)), false)).toEqual([]);
  });
});

describe('renderReport', () => {
  it('lists every budget, the status and the exceptions', () => {
    const path = tempFile();
    recordResult('leaf_edit_p95', 80, 'a | b', path);
    recordResult('cold_start', 6000, 'slow', path);
    const unmeasurable = {
      id: 'deployed_only',
      label: 'A budget that only exists in a deployed environment',
      limit: 1000,
      unit: 'ms',
      source: 'server',
      notMeasurable: 'Needs a deployed environment.',
    } as const;
    const budgets = [...BUDGETS, unmeasurable];
    const report = renderReport(
      evaluate(readResults(path), { leaf_edit_p95: 70 }, budgets),
      '2026-12-18',
    );
    for (const budget of budgets) {
      expect(report).toContain(budget.label);
    }
    expect(report).toContain('# Benchmark report');
    expect(report).toContain('**Over budget**');
    expect(report).toContain('a / b');
    expect(report).toContain('## Exceptions awaiting approval');
    expect(report).toContain('budget(s) need attention');
  });

  it('says every budget was met when they all were', () => {
    const path = tempFile();
    for (const budget of BUDGETS) {
      recordResult(budget.id, 1, 'ok', path);
    }
    const report = renderReport(evaluate(readResults(path)), '2026-12-18');
    expect(report).toContain('Every measurable budget was measured and met.');
    expect(report).not.toContain('Exceptions awaiting approval');
  });
});
