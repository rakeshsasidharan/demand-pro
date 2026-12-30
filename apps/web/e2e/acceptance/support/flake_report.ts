/**
 * Flake tracking for the acceptance suite (issue #35). The suite never retries, so a flaky test
 * shows as a failed CI job that passes when the job is re-run on the same commit. Two reports:
 *
 * - the run summary, from Playwright's JSON report: what passed, what failed and why, and what
 *   the tests attached (Scenario E's scroll timings);
 * - the flake history, from the GitHub API: over a window of days, how many acceptance jobs on
 *   main failed, how many of those passed on a re-run (flakes), and how long main has been
 *   clean.
 */

/** The parts of Playwright's JSON reporter output this report reads. */
export interface PlaywrightJsonReport {
  readonly suites?: readonly JsonSuite[];
  readonly stats?: { readonly duration?: number };
}

interface JsonSuite {
  readonly title: string;
  readonly suites?: readonly JsonSuite[];
  readonly specs?: readonly JsonSpec[];
}

interface JsonSpec {
  readonly title: string;
  readonly file?: string;
  readonly tests: readonly JsonTest[];
}

interface JsonTest {
  readonly status: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  readonly annotations?: readonly { readonly type: string; readonly description?: string }[];
  readonly results: readonly {
    readonly status: string;
    readonly duration: number;
    readonly error?: { readonly message?: string };
  }[];
}

export interface RunSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly flaky: number;
  readonly skipped: number;
  readonly durationMs: number;
  readonly failures: readonly { readonly title: string; readonly error: string }[];
  readonly notes: readonly {
    readonly title: string;
    readonly type: string;
    readonly text: string;
  }[];
}

/** The first line of an error, without the colour codes Playwright adds. */
function firstLine(message: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  const plain = (message ?? '').replace(/\u001b\[[0-9;]*m/g, '');
  return (
    plain
      .split('\n')
      .find((line) => line.trim() !== '')
      ?.trim() ?? 'No error message'
  );
}

/** Counts the outcome of every test in a Playwright JSON report. */
export function summarizeRun(report: PlaywrightJsonReport): RunSummary {
  let passed = 0;
  let failed = 0;
  let flaky = 0;
  let skipped = 0;
  const failures: { title: string; error: string }[] = [];
  const notes: { title: string; type: string; text: string }[] = [];

  const visit = (suite: JsonSuite, path: readonly string[]) => {
    const here = suite.title === '' ? path : [...path, suite.title];
    for (const spec of suite.specs ?? []) {
      const title = [...here, spec.title].join(' › ');
      for (const test of spec.tests) {
        if (test.status === 'expected') passed += 1;
        else if (test.status === 'skipped') skipped += 1;
        else if (test.status === 'flaky') flaky += 1;
        else {
          failed += 1;
          const last = test.results[test.results.length - 1];
          failures.push({ title, error: firstLine(last?.error?.message) });
        }
        for (const annotation of test.annotations ?? []) {
          if (annotation.type === 'skip' || annotation.description === undefined) continue;
          notes.push({ title, type: annotation.type, text: annotation.description });
        }
      }
    }
    for (const child of suite.suites ?? []) visit(child, here);
  };
  for (const suite of report.suites ?? []) visit(suite, []);

  return {
    total: passed + failed + flaky + skipped,
    passed,
    failed,
    flaky,
    skipped,
    durationMs: report.stats?.duration ?? 0,
    failures,
    notes,
  };
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Table cells must not break the Markdown table. */
function cellText(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function renderRunSummary(summary: RunSummary, fixture: string): string {
  const lines = [
    `## Acceptance suite (${fixture} fixture)`,
    '',
    '| Passed | Failed | Flaky | Skipped | Duration |',
    '| ---: | ---: | ---: | ---: | ---: |',
    `| ${String(summary.passed)} | ${String(summary.failed)} | ${String(summary.flaky)} | ${String(
      summary.skipped,
    )} | ${seconds(summary.durationMs)} |`,
  ];
  if (summary.failures.length > 0) {
    lines.push('', '### Failures', '', '| Test | Error |', '| --- | --- |');
    for (const failure of summary.failures) {
      lines.push(`| ${cellText(failure.title)} | ${cellText(failure.error)} |`);
    }
    lines.push(
      '',
      'The suite does not retry. If a re-run of this job passes on the same commit, the failure ' +
        'was a flake: fix the test before merging more.',
    );
  }
  if (summary.notes.length > 0) {
    lines.push('', '### Measurements', '', '| Test | What | Value |', '| --- | --- | --- |');
    for (const note of summary.notes) {
      lines.push(`| ${cellText(note.title)} | ${cellText(note.type)} | ${cellText(note.text)} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** One attempt of the acceptance job in one CI run on main. */
export interface JobAttempt {
  readonly runId: number;
  readonly attempt: number;
  readonly sha: string;
  readonly conclusion: string | null;
  /** ISO time the attempt's job finished, or started when it has not finished. */
  readonly at: string;
}

export interface FlakeHistory {
  readonly runs: number;
  readonly attempts: number;
  readonly failedAttempts: number;
  /** Runs with a failed attempt that a later attempt of the same run passed. */
  readonly flakyRuns: number;
  /** Runs whose last attempt still failed: real failures, not flakes. */
  readonly failedRuns: number;
  /** Failed attempts as a share of all finished attempts. */
  readonly failureRate: number;
  readonly lastFailureAt: string | undefined;
}

const FINISHED_FAILURES = new Set(['failure', 'timed_out']);
const FINISHED = new Set(['success', 'failure', 'timed_out']);

/** Works out how often the acceptance job failed on main, and how often only a re-run fixed it. */
export function flakeHistory(attempts: readonly JobAttempt[]): FlakeHistory {
  const finished = attempts.filter((a) => a.conclusion !== null && FINISHED.has(a.conclusion));
  const byRun = new Map<number, JobAttempt[]>();
  for (const attempt of finished) {
    byRun.set(attempt.runId, [...(byRun.get(attempt.runId) ?? []), attempt]);
  }
  let flakyRuns = 0;
  let failedRuns = 0;
  for (const runAttempts of byRun.values()) {
    const ordered = [...runAttempts].sort((a, b) => a.attempt - b.attempt);
    const failedOnce = ordered.some((a) => FINISHED_FAILURES.has(a.conclusion ?? ''));
    const last = ordered[ordered.length - 1];
    if (last !== undefined && FINISHED_FAILURES.has(last.conclusion ?? '')) failedRuns += 1;
    else if (failedOnce) flakyRuns += 1;
  }
  const failures = finished.filter((a) => FINISHED_FAILURES.has(a.conclusion ?? ''));
  const lastFailureAt = failures
    .map((a) => a.at)
    .sort()
    .at(-1);
  return {
    runs: byRun.size,
    attempts: finished.length,
    failedAttempts: failures.length,
    flakyRuns,
    failedRuns,
    failureRate: finished.length === 0 ? 0 : failures.length / finished.length,
    lastFailureAt,
  };
}

export function renderHistory(history: FlakeHistory, days: number, now: Date): string {
  const since =
    history.lastFailureAt === undefined
      ? `no failure in the last ${String(days)} days`
      : `${String(Math.floor((now.getTime() - Date.parse(history.lastFailureAt)) / 86_400_000))} days (last failure ${history.lastFailureAt})`;
  return [
    `## Acceptance flake history (main, last ${String(days)} days)`,
    '',
    '| Runs | Attempts | Failed attempts | Flaky runs | Failed runs | Failure rate | Clean for |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | --- |',
    `| ${String(history.runs)} | ${String(history.attempts)} | ${String(history.failedAttempts)} | ${String(
      history.flakyRuns,
    )} | ${String(history.failedRuns)} | ${(history.failureRate * 100).toFixed(1)}% | ${since} |`,
    '',
    'A flaky run failed and then passed when re-run on the same commit. The goal (#35) is no ' +
      `flaky runs on main for 14 days.`,
    '',
  ].join('\n');
}
