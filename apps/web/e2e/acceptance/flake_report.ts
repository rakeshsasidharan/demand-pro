/**
 * The acceptance suite's flake reports (issue #35), for CI.
 *
 *   tsx e2e/acceptance/flake_report.ts summary [--report <results.json>] [--fixture 1k|10k|50k]
 *   tsx e2e/acceptance/flake_report.ts history [--days 14] [--workflow ci.yml] [--job Acceptance]
 *
 * `summary` reads Playwright's JSON report. `history` reads the GitHub API (GITHUB_TOKEN with
 * `actions: read`, GITHUB_REPOSITORY) for the acceptance job's attempts on main. Both print
 * Markdown and append it to the job summary when GITHUB_STEP_SUMMARY is set.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  flakeHistory,
  renderHistory,
  renderRunSummary,
  summarizeRun,
  type JobAttempt,
  type PlaywrightJsonReport,
} from './support/flake_report';

function publish(markdown: string): void {
  process.stdout.write(markdown);
  const summaryFile = process.env['GITHUB_STEP_SUMMARY'];
  if (summaryFile !== undefined && summaryFile !== '') appendFileSync(summaryFile, markdown);
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} must be set`);
  return value;
}

async function github<T>(path: string): Promise<T> {
  const api = process.env['GITHUB_API_URL'] ?? 'https://api.github.com';
  const response = await fetch(`${api}${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${required('GITHUB_TOKEN')}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!response.ok) {
    throw new Error(`GitHub API ${path} answered ${String(response.status)}`);
  }
  return (await response.json()) as T;
}

interface WorkflowRun {
  readonly id: number;
  readonly head_sha: string;
  readonly run_attempt: number;
}

interface Job {
  readonly name: string;
  readonly conclusion: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
}

/** Every attempt of the jobs named `jobPrefix…` in the workflow's runs on main since `since`. */
async function acceptanceAttempts(
  workflow: string,
  jobPrefix: string,
  since: Date,
): Promise<JobAttempt[]> {
  const repo = required('GITHUB_REPOSITORY');
  const created = since.toISOString().slice(0, 10);
  const runs: WorkflowRun[] = [];
  for (let page = 1; ; page += 1) {
    const batch = await github<{ workflow_runs: WorkflowRun[] }>(
      `/repos/${repo}/actions/workflows/${workflow}/runs?branch=main&event=push&created=%3E%3D${created}&per_page=100&page=${String(page)}`,
    );
    runs.push(...batch.workflow_runs);
    if (batch.workflow_runs.length < 100) break;
  }
  const attempts: JobAttempt[] = [];
  for (const run of runs) {
    for (let attempt = 1; attempt <= run.run_attempt; attempt += 1) {
      const { jobs } = await github<{ jobs: Job[] }>(
        `/repos/${repo}/actions/runs/${String(run.id)}/attempts/${String(attempt)}/jobs?per_page=100`,
      );
      for (const job of jobs.filter((j) => j.name.startsWith(jobPrefix))) {
        attempts.push({
          runId: run.id,
          attempt,
          sha: run.head_sha,
          conclusion: job.conclusion,
          at: job.completed_at ?? job.started_at ?? new Date(0).toISOString(),
        });
      }
    }
  }
  return attempts;
}

async function main(argv: readonly string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: [...rest],
    options: {
      report: { type: 'string', default: 'test-results/acceptance/results.json' },
      fixture: { type: 'string', default: process.env['DEMANDPRO_ACCEPTANCE_FIXTURE'] ?? '1k' },
      days: { type: 'string', default: '14' },
      workflow: { type: 'string', default: 'ci.yml' },
      job: { type: 'string', default: 'Acceptance' },
    },
  });
  if (command === 'summary') {
    const report = JSON.parse(readFileSync(values.report, 'utf8')) as PlaywrightJsonReport;
    publish(renderRunSummary(summarizeRun(report), values.fixture));
    return;
  }
  if (command === 'history') {
    const days = Number(values.days);
    if (!Number.isInteger(days) || days < 1) throw new Error('--days must be a whole number');
    const now = new Date();
    const since = new Date(now.getTime() - days * 86_400_000);
    const attempts = await acceptanceAttempts(values.workflow, values.job, since);
    publish(renderHistory(flakeHistory(attempts), days, now));
    return;
  }
  throw new Error('Usage: flake_report.ts summary|history [options]');
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
