import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  environment?: string;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const GITHUB = fileURLToPath(new URL('../.github/', import.meta.url));
const read = (path: string): Promise<string> => readFile(join(GITHUB, path), 'utf8');
const load = async (path: string): Promise<Workflow> => parse(await read(path)) as Workflow;

const deploy = await load('workflows/deploy.yml');
const rollback = await load('workflows/rollback.yml');
const ci = await load('workflows/ci.yml');
const cdkDiff = await load('workflows/cdk-diff.yml');
const deployAction = parse(await read('actions/deploy-environment/action.yml')) as {
  inputs: Record<string, unknown>;
  runs: { steps: Step[] };
};
const rollbackAction = parse(await read('actions/rollback-environment/action.yml')) as {
  runs: { steps: Step[] };
};

async function allPipelineFiles(): Promise<Array<{ path: string; text: string }>> {
  const files = [
    'workflows/ci.yml',
    'workflows/cdk-diff.yml',
    'workflows/deploy.yml',
    'workflows/rollback.yml',
    'actions/deploy-environment/action.yml',
    'actions/rollback-environment/action.yml',
  ];
  const scripts = new URL('../infra/scripts/', import.meta.url);
  const result = await Promise.all(files.map(async (path) => ({ path, text: await read(path) })));
  for (const name of await readdir(scripts)) {
    result.push({
      path: `infra/scripts/${name}`,
      text: await readFile(new URL(name, scripts), 'utf8'),
    });
  }
  return result;
}

const needs = (job: Job): string[] =>
  job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];

describe('deploy workflow', () => {
  it('runs on pushes to main only', () => {
    expect(Object.keys(deploy.on)).toEqual(['push']);
    expect(deploy.on['push']).toEqual({ branches: ['main'] });
  });

  it('builds once and stores the Lambda bundles and the web build by SHA', () => {
    const uploads = deploy.jobs['build']!.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact'),
    );
    expect(uploads.map((step) => step.with?.['name'])).toEqual([
      'lambda-${{ github.sha }}',
      'web-${{ github.sha }}',
    ]);
    const builds = deploy.jobs['build']!.steps.map((step) => step.run ?? '').join('\n');
    expect(builds).toContain('@demandpro/api build:lambda');
    expect(builds).toContain('@demandpro/web build');
    for (const [name, job] of Object.entries(deploy.jobs)) {
      if (name !== 'build') {
        expect(JSON.stringify(job.steps)).not.toMatch(/build:lambda|vite build/);
      }
    }
  });

  it('never gives the build job an OIDC token', () => {
    expect(deploy.permissions).toEqual({ contents: 'read' });
    expect(deploy.jobs['build']!.permissions).toBeUndefined();
  });

  it('deploys dev on main without a GitHub Environment, so the OIDC subject is the main ref', () => {
    const dev = deploy.jobs['deploy-dev']!;
    expect(dev.environment).toBeUndefined();
    expect(dev.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(needs(dev)).toEqual(['build']);
  });

  it('promotes the same artefacts from dev straight to the prod environment', () => {
    expect(deploy.jobs['deploy-prod']!.environment).toBe('prod');
    expect(needs(deploy.jobs['deploy-prod']!)).toEqual(['deploy-dev']);
    for (const job of Object.values(deploy.jobs).filter((each) => each.environment !== undefined)) {
      expect(job.permissions?.['id-token']).toBe('write');
    }
  });

  it('has no staging environment: only build, dev and prod jobs', () => {
    expect(Object.keys(deploy.jobs)).toEqual(['build', 'deploy-dev', 'deploy-prod']);
    expect(Object.keys(rollback.jobs)).toEqual(['rollback-dev', 'rollback-prod']);
  });

  it('serialises deploys per environment without cancelling one that is running', () => {
    const groups = Object.values(deploy.jobs)
      .filter((job) => job.concurrency !== undefined)
      .map((job) => [job.concurrency?.group, job.concurrency?.['cancel-in-progress']]);
    expect(groups).toEqual([
      ['deploy-dev', false],
      ['deploy-prod', false],
    ]);
  });

  it.each(['deploy-dev', 'deploy-prod'])(
    '%s passes the deploy role, account, zone and ALERT_EMAIL from repository variables',
    (name) => {
      const step = deploy.jobs[name]!.steps.find((each) =>
        each.uses?.includes('deploy-environment'),
      );
      expect(step?.with).toMatchObject({
        sha: '${{ github.sha }}',
        'role-arn': '${{ vars.AWS_DEPLOY_ROLE_ARN }}',
        region: '${{ vars.AWS_REGION }}',
        'account-id': '${{ vars.AWS_ACCOUNT_ID }}',
        'hosted-zone-id': '${{ vars.HOSTED_ZONE_ID }}',
        'alert-email': '${{ vars.ALERT_EMAIL }}',
      });
      expect(deploy.jobs[name]!.steps[0]?.uses).toMatch(/^actions\/checkout@/);
    },
  );

  it('passes the environment that matches each job', () => {
    for (const name of ['dev', 'prod']) {
      const step = deploy.jobs[`deploy-${name}`]!.steps.find((each) =>
        each.uses?.includes('deploy-environment'),
      );
      expect(step?.with?.['environment']).toBe(name);
    }
  });
});

describe('deploy-environment action', () => {
  it('assumes the role through OIDC and exports the alert email as DEMANDPRO_ALERT_EMAIL', () => {
    const steps = deployAction.runs.steps;
    const credentials = steps.find((step) =>
      step.uses?.startsWith('aws-actions/configure-aws-credentials'),
    );
    expect(credentials?.with).toMatchObject({
      'role-to-assume': '${{ inputs.role-arn }}',
      'aws-region': '${{ inputs.region }}',
    });
    const run = steps.find((step) => step.run?.includes('deploy_environment.sh'));
    expect(run?.env?.['DEMANDPRO_ALERT_EMAIL']).toBe('${{ inputs.alert-email }}');
    expect(run?.env?.['AWS_ACCOUNT_ID']).toBe('${{ inputs.account-id }}');
  });

  it('downloads the artefacts built for the SHA before it signs in', () => {
    const steps = deployAction.runs.steps;
    const names = steps.map((step) => step.with?.['name']).filter(Boolean);
    expect(names).toEqual(['lambda-${{ inputs.sha }}', 'web-${{ inputs.sha }}']);
    const download = steps.findIndex((step) => step.uses?.startsWith('actions/download-artifact'));
    const credentials = steps.findIndex((step) =>
      step.uses?.startsWith('aws-actions/configure-aws-credentials'),
    );
    expect(download).toBeLessThan(credentials);
  });

  it('requires every input the script needs', () => {
    expect(Object.keys(deployAction.inputs).sort()).toEqual([
      'account-id',
      'alert-email',
      'convert-attributes',
      'environment',
      'hosted-zone-id',
      'region',
      'role-arn',
      'sha',
    ]);
    expect(deployAction.inputs['convert-attributes']).toMatchObject({
      required: false,
      default: 'false',
    });
  });
});

describe('rollback workflow', () => {
  it('is started by hand with an environment and an optional SHA', () => {
    expect(Object.keys(rollback.on)).toEqual(['workflow_dispatch']);
    const inputs = (
      rollback.on['workflow_dispatch'] as { inputs: Record<string, { options?: string[] }> }
    ).inputs;
    expect(inputs['environment']?.options).toEqual(['dev', 'prod']);
    expect(inputs['sha']).toBeDefined();
  });

  it('has one job per environment, gated like the deploy jobs', () => {
    expect(rollback.jobs['rollback-dev']!.environment).toBeUndefined();
    expect(rollback.jobs['rollback-prod']!.environment).toBe('prod');
    for (const name of ['dev', 'prod']) {
      expect(rollback.jobs[`rollback-${name}`]!.if).toBe(`inputs.environment == '${name}'`);
    }
  });

  it('shares the deploy concurrency groups, so a rollback never overlaps a deploy', () => {
    for (const name of ['dev', 'prod']) {
      expect(rollback.jobs[`rollback-${name}`]!.concurrency?.group).toBe(`deploy-${name}`);
    }
  });

  it('runs the rollback script and a smoke test, and never the migrate step', () => {
    const text = rollbackAction.runs.steps.map((step) => step.run ?? '').join('\n');
    expect(text).toContain('infra/scripts/rollback.sh');
    expect(text).toContain('smoke_check.sh');
    expect(text).not.toMatch(/migrate|cdk/);
  });
});

describe('pull request diff workflow', () => {
  const diff = cdkDiff.jobs['cdk-diff']!;

  it('runs on pull requests only', () => {
    expect(Object.keys(cdkDiff.on)).toEqual(['pull_request']);
  });

  it('signs in with the read-only diff role, never the deploy role', () => {
    const text = JSON.stringify(cdkDiff);
    expect(text).toContain('vars.AWS_DIFF_ROLE_ARN');
    expect(text).not.toContain('AWS_DEPLOY_ROLE_ARN');
    expect(diff.environment).toBeUndefined();
  });

  it('runs only for pull requests from this repository, which can get an OIDC token', () => {
    expect(diff.if).toContain("github.event_name == 'pull_request'");
    expect(diff.if).toContain('github.event.pull_request.head.repo.full_name == github.repository');
  });

  it('compares templates against dev and passes ALERT_EMAIL through', () => {
    const step = diff.steps.find((each) => each.run?.includes('cdk diff'));
    expect(step?.run).toContain("'DemandPro-dev-*'");
    expect(step?.run).toContain('--method=template');
    expect(step?.env?.['DEMANDPRO_ALERT_EMAIL']).toBe('${{ vars.ALERT_EMAIL }}');
    expect(diff.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
  });
});

describe('ci workflow', () => {
  it('never gets an OIDC token or AWS credentials', () => {
    expect(ci.permissions).toEqual({ contents: 'read' });
    for (const job of Object.values(ci.jobs)) {
      expect(job.permissions).toBeUndefined();
      expect(JSON.stringify(job)).not.toContain('configure-aws-credentials');
    }
  });

  it('passes ALERT_EMAIL to synth and fails when the budgets are not synthesised', () => {
    const steps = ci.jobs['verify']!.steps;
    expect(steps.find((step) => step.name === 'CDK synth')?.env?.['DEMANDPRO_ALERT_EMAIL']).toBe(
      '${{ vars.ALERT_EMAIL }}',
    );
    const check = steps.find((step) => step.name === 'Check budgets are synthesised');
    expect(check?.run).toContain('AWS::Budgets::Budget');
  });

  it('lints the workflows with actionlint', () => {
    const step = ci.jobs['actionlint']!.steps.find((each) => each.uses?.includes('actionlint'));
    expect(step).toBeDefined();
  });
});

describe('pipeline hygiene', () => {
  it('hard-codes no AWS account ID, keys or secrets', async () => {
    for (const { path, text } of await allPipelineFiles()) {
      // A 12-digit run could only be an account ID (CI's all-zero synth placeholder is fine).
      expect(text, `${path} contains a 12-digit number`).not.toMatch(
        /(?<![\d.])(?!0{12})\d{12}(?!\d)/,
      );
      expect(text, `${path} mentions static credentials`).not.toMatch(
        /AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|secrets\.AWS/,
      );
      expect(text, `${path} embeds an email address`).not.toMatch(/[\w.+-]+@[\w-]+\.[a-z]{2,}/i);
    }
  });

  it('pins every third-party action to a version tag', async () => {
    for (const { path, text } of await allPipelineFiles()) {
      for (const match of text.matchAll(/uses:\s*([^\s#]+)/g)) {
        const reference = match[1] ?? '';
        if (!reference.startsWith('./')) {
          expect(reference, `${path}: ${reference}`).toMatch(/@v\d+/);
        }
      }
    }
  });

  it('keeps run steps free of expression injection from event data', async () => {
    for (const { path, text } of await allPipelineFiles()) {
      for (const match of text.matchAll(/run:\s*[|>]?-?\s*\n?([\s\S]*?)(?=\n\s*-\s|\n\S|$)/g)) {
        expect(match[1] ?? '', path).not.toMatch(/\$\{\{\s*(github\.event|inputs)\./);
      }
    }
  });
});
