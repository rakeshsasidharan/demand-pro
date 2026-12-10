import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}

interface WorkflowJob {
  if?: string;
  steps: WorkflowStep[];
}

interface Workflow {
  on: { pull_request?: { types?: string[] } | null; push?: { branches?: string[] } };
  permissions?: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
}

const workflow = parse(
  await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
) as Workflow;

const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
const verifyJob = workflow.jobs['verify'];
const verifyRunCommands = (verifyJob?.steps ?? []).flatMap((step) =>
  step.run === undefined ? [] : [step.run.trim()],
);

const prBaseJob = workflow.jobs['pr-base'];
const prBaseStep = prBaseJob?.steps.find((step) => step.run !== undefined);

function runBaseCheck(baseRef: string): { status: number | null; output: string } {
  const result = spawnSync('bash', ['-e', '-c', prBaseStep?.run ?? 'exit 99'], {
    env: { PATH: process.env['PATH'] ?? '', BASE_REF: baseRef },
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe('CI workflow', () => {
  it('runs on pull requests', () => {
    expect(workflow.on).toHaveProperty('pull_request');
  });

  it('runs on pushes to main', () => {
    expect(workflow.on.push?.branches).toContain('main');
  });

  it('uses read-only repository permissions', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
  });

  it('re-runs when a pull request is edited, so a PR re-pointed to main is checked again', () => {
    expect(workflow.on.pull_request?.types).toEqual(
      expect.arrayContaining(['opened', 'synchronize', 'reopened', 'edited']),
    );
  });

  it('runs the required checks in order', () => {
    const required = [
      'pnpm install --frozen-lockfile',
      'pnpm typecheck',
      'pnpm lint',
      'pnpm format:check',
      'pnpm test',
      'pnpm --filter @demandpro/api build:lambda',
      'pnpm --filter infra synth',
      "grep -q 'AWS::Budgets::Budget' infra/cdk.out/DemandPro-dev-Observability.template.json",
    ];

    expect(verifyRunCommands).toEqual(required);
  });

  it('synthesises the CDK app without AWS credentials, from repository variables', () => {
    const synth = verifyJob?.steps.find((step) => step.run?.trim() === 'pnpm --filter infra synth');

    expect(synth?.env).toEqual({
      DEMANDPRO_ACCOUNT_ID: "${{ vars.AWS_ACCOUNT_ID || '000000000000' }}",
      DEMANDPRO_HOSTED_ZONE_ID: "${{ vars.HOSTED_ZONE_ID || 'Z0000000000000000000' }}",
      DEMANDPRO_ALERT_EMAIL: '${{ vars.ALERT_EMAIL }}',
    });
    expect(steps.some((step) => step.uses?.includes('configure-aws-credentials'))).toBe(false);
  });

  it('takes the Node.js version from .nvmrc and caches pnpm', () => {
    const setupNode = steps.find((step) => step.uses?.startsWith('actions/setup-node@'));

    expect(setupNode?.with).toMatchObject({ 'node-version-file': '.nvmrc', cache: 'pnpm' });
  });

  it('installs pnpm from the packageManager pin', () => {
    const setupPnpm = steps.find((step) => step.uses?.startsWith('pnpm/action-setup@'));

    expect(setupPnpm).toBeDefined();
    expect(setupPnpm?.with?.['version']).toBeUndefined();
  });

  it('pins every action to a version', () => {
    for (const step of steps) {
      if (step.uses !== undefined) {
        expect(step.uses).toMatch(/@v\d+/);
      }
    }
  });
});

describe('PR base branch check', () => {
  it('runs only for pull requests', () => {
    expect(prBaseJob?.if).toBe("github.event_name == 'pull_request'");
  });

  it('reads the base branch from an environment variable, not shell interpolation', () => {
    expect(prBaseStep?.env).toEqual({ BASE_REF: '${{ github.base_ref }}' });
    expect(prBaseStep?.run).not.toContain('${{');
  });

  it('passes when the pull request targets main', () => {
    const { status, output } = runBaseCheck('main');

    expect(status).toBe(0);
    expect(output).toContain('Base branch is main.');
  });

  it('fails and names the base branch when the pull request is stacked', () => {
    const { status, output } = runBaseCheck('5-expansion-state');

    expect(status).toBe(1);
    expect(output).toContain('::error title=Stacked pull request::');
    expect(output).toContain("targets '5-expansion-state', not main");
  });

  it('treats a branch whose name only contains main as stacked', () => {
    expect(runBaseCheck('main-hotfix').status).toBe(1);
  });
});
