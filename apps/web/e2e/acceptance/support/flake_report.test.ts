import { describe, expect, it } from 'vitest';
import {
  flakeHistory,
  renderHistory,
  renderRunSummary,
  summarizeRun,
  type JobAttempt,
  type PlaywrightJsonReport,
} from './flake_report';

const report: PlaywrightJsonReport = {
  stats: { duration: 12_345 },
  suites: [
    {
      title: 'scenarios.spec.ts',
      specs: [],
      suites: [
        {
          title: 'PS §13.3 acceptance scenarios',
          specs: [
            {
              title: 'A: roll-up',
              tests: [{ status: 'expected', results: [{ status: 'passed', duration: 10 }] }],
            },
            {
              title: 'B: mixed | levels',
              tests: [
                {
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      duration: 20,
                      error: { message: '\u001b[31mError: expected 3\u001b[39m\n  at line 4' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      title: 'scale.spec.ts',
      specs: [
        {
          title: 'E: scale',
          tests: [
            {
              status: 'skipped',
              annotations: [{ type: 'skip', description: 'nightly only' }],
              results: [],
            },
          ],
        },
        {
          title: 'E2: timings',
          tests: [
            {
              status: 'flaky',
              annotations: [{ type: 'scroll-to-values-ms', description: '120, 340' }],
              results: [{ status: 'passed', duration: 30 }],
            },
          ],
        },
      ],
    },
  ],
};

describe('summarizeRun', () => {
  it('counts every outcome, keeps the first error line and the measurements', () => {
    const summary = summarizeRun(report);
    expect(summary).toMatchObject({
      total: 4,
      passed: 1,
      failed: 1,
      flaky: 1,
      skipped: 1,
      durationMs: 12_345,
    });
    expect(summary.failures).toEqual([
      {
        title: 'scenarios.spec.ts › PS §13.3 acceptance scenarios › B: mixed | levels',
        error: 'Error: expected 3',
      },
    ]);
    // A skip reason is not a measurement.
    expect(summary.notes).toEqual([
      { title: 'scale.spec.ts › E2: timings', type: 'scroll-to-values-ms', text: '120, 340' },
    ]);
  });

  it('reads an empty report as no tests', () => {
    expect(summarizeRun({})).toMatchObject({ total: 0, failures: [], durationMs: 0 });
  });
});

describe('renderRunSummary', () => {
  it('writes the counts, the failures and the measurements as Markdown tables', () => {
    const markdown = renderRunSummary(summarizeRun(report), '1k');
    expect(markdown).toContain('## Acceptance suite (1k fixture)');
    expect(markdown).toContain('| 1 | 1 | 1 | 1 | 12.3 s |');
    // A pipe in a title is escaped so the table keeps its columns.
    expect(markdown).toContain('B: mixed \\| levels | Error: expected 3 |');
    expect(markdown).toContain('| scale.spec.ts › E2: timings | scroll-to-values-ms | 120, 340 |');
    expect(markdown).toContain('re-run');
  });

  it('leaves out the failure and measurement sections when there are none', () => {
    const markdown = renderRunSummary(summarizeRun({}), '50k');
    expect(markdown).not.toContain('### Failures');
    expect(markdown).not.toContain('### Measurements');
  });
});

const attempt = (
  runId: number,
  n: number,
  conclusion: string | null,
  at = '2026-12-20T10:00:00Z',
): JobAttempt => ({ runId, attempt: n, sha: `sha${String(runId)}`, conclusion, at });

describe('flakeHistory', () => {
  it('tells flakes (fixed by a re-run) from real failures and ignores unfinished jobs', () => {
    const history = flakeHistory([
      attempt(1, 1, 'success'),
      attempt(2, 1, 'failure', '2026-12-21T10:00:00Z'),
      attempt(2, 2, 'success'),
      attempt(3, 1, 'failure', '2026-12-22T10:00:00Z'),
      attempt(3, 2, 'timed_out', '2026-12-23T10:00:00Z'),
      attempt(4, 1, null),
      attempt(5, 1, 'cancelled'),
    ]);
    expect(history).toEqual({
      runs: 3,
      attempts: 5,
      failedAttempts: 3,
      flakyRuns: 1,
      failedRuns: 1,
      failureRate: 3 / 5,
      lastFailureAt: '2026-12-23T10:00:00Z',
    });
  });

  it('orders attempts by number, not by the order the API listed them', () => {
    const history = flakeHistory([attempt(7, 2, 'success'), attempt(7, 1, 'failure')]);
    expect(history.flakyRuns).toBe(1);
    expect(history.failedRuns).toBe(0);
  });

  it('is empty without attempts', () => {
    expect(flakeHistory([])).toEqual({
      runs: 0,
      attempts: 0,
      failedAttempts: 0,
      flakyRuns: 0,
      failedRuns: 0,
      failureRate: 0,
      lastFailureAt: undefined,
    });
  });
});

describe('renderHistory', () => {
  const now = new Date('2026-12-29T10:00:00Z');

  it('says how long main has been clean', () => {
    const markdown = renderHistory(
      flakeHistory([attempt(2, 1, 'failure', '2026-12-25T09:00:00Z'), attempt(2, 2, 'success')]),
      14,
      now,
    );
    expect(markdown).toContain(
      '| 1 | 2 | 1 | 1 | 0 | 50.0% | 4 days (last failure 2026-12-25T09:00:00Z) |',
    );
  });

  it('reports a clean window', () => {
    const markdown = renderHistory(flakeHistory([attempt(1, 1, 'success')]), 14, now);
    expect(markdown).toContain('no failure in the last 14 days');
  });
});
