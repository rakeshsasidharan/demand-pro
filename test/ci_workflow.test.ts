import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface WorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}

interface Workflow {
  on: { pull_request?: unknown; push?: { branches?: string[] } };
  permissions?: Record<string, string>;
  jobs: Record<string, { steps: WorkflowStep[] }>;
}

const workflow = parse(
  await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'),
) as Workflow;

const steps = Object.values(workflow.jobs).flatMap((job) => job.steps);
const runCommands = steps.flatMap((step) => (step.run === undefined ? [] : [step.run.trim()]));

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

  it('runs the required checks in order', () => {
    const required = [
      'pnpm install --frozen-lockfile',
      'pnpm typecheck',
      'pnpm lint',
      'pnpm format:check',
      'pnpm test',
    ];

    expect(runCommands).toEqual(required);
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
