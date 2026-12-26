import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_GITHUB_REPOSITORY,
  ENVIRONMENT_NAMES,
  resolveGithubSubjectPrefix,
  type EnvironmentName,
  type InfraSettings,
} from '../lib/config';
import { buildDemandProApp, type DemandProStacks } from '../lib/demandpro_app';

/** AWS documentation placeholders. They are test fixtures, not real identifiers. */
export const TEST_ACCOUNT = '123456789012';
export const TEST_HOSTED_ZONE_ID = 'Z0TESTZONE0000000000';

/** Creates a bundle directory shaped like the output of `pnpm --filter @demandpro/api build:lambda`. */
export function createBundleDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), 'demandpro-bundle-'));
  for (const name of [
    'api',
    'auth',
    'import',
    'snapshot',
    'compaction',
    'projection',
    'gc',
    'dr-bundle',
    'migrate',
  ]) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'index.mjs'), 'export const handler = async () => ({});\n');
  }
  return root;
}

export function testSettings(overrides: Partial<InfraSettings> = {}): InfraSettings {
  return {
    account: TEST_ACCOUNT,
    hostedZoneId: TEST_HOSTED_ZONE_ID,
    hostedZoneName: 'rpillai.dev',
    appDomain: 'demandpro.rpillai.dev',
    enableWaf: false,
    lambdaBundleDir: createBundleDirectory(),
    githubRepository: DEFAULT_GITHUB_REPOSITORY,
    githubOidcProviderArn: undefined,
    cdkQualifier: 'hnb659fds',
    alertEmail: undefined,
    liveVersions: {},
    sessionKeyVersions: {},
    restoredClusters: {},
    restoredTables: {},
    ...overrides,
    // Derived the same way loadSettings does, so overriding the repository alone follows it.
    githubSubjectPrefix: resolveGithubSubjectPrefix(
      overrides.githubRepository ?? DEFAULT_GITHUB_REPOSITORY,
      overrides.githubSubjectPrefix,
    ),
  };
}

export interface SynthesisedApp {
  readonly stacks: DemandProStacks;
  readonly settings: InfraSettings;
}

export function synthesise(overrides: Partial<InfraSettings> = {}): SynthesisedApp {
  const settings = testSettings(overrides);
  const app = new App({ outdir: mkdtempSync(join(tmpdir(), 'demandpro-cdk-out-')) });
  return { stacks: buildDemandProApp(app, settings), settings };
}

export type StackKind = 'cert' | 'network' | 'data' | 'app' | 'observability' | 'drBucket';
export const STACK_KINDS: readonly StackKind[] = [
  'cert',
  'network',
  'data',
  'app',
  'observability',
  'drBucket',
];

export function templateFor(
  stacks: DemandProStacks,
  env: EnvironmentName,
  kind: StackKind,
): Template {
  return Template.fromStack(stacks.environments[env][kind]);
}

/** Every template of one environment's stacks. */
export function environmentTemplates(stacks: DemandProStacks, env: EnvironmentName): Template[] {
  return STACK_KINDS.map((kind) => templateFor(stacks, env, kind));
}

export function allTemplates(stacks: DemandProStacks): Template[] {
  return [
    Template.fromStack(stacks.deployAccess),
    Template.fromStack(stacks.accountBudget),
    ...ENVIRONMENT_NAMES.flatMap((env) => [
      ...environmentTemplates(stacks, env),
      ...[stacks.environments[env].backup, stacks.environments[env].backupVault]
        .filter((stack) => stack !== undefined)
        .map((stack) => Template.fromStack(stack)),
    ]),
  ];
}

/** Returns every IAM statement defined in a template, from policies and inline role policies. */
export function iamStatements(template: Template): Array<Record<string, unknown>> {
  const statements: Array<Record<string, unknown>> = [];
  const collect = (document: unknown): void => {
    const raw = (document as { Statement?: unknown } | undefined)?.Statement;
    if (Array.isArray(raw)) {
      statements.push(...(raw as Array<Record<string, unknown>>));
    } else if (raw !== undefined) {
      statements.push(raw as Record<string, unknown>);
    }
  };
  for (const resource of Object.values(template.findResources('AWS::IAM::Policy'))) {
    collect((resource.Properties as { PolicyDocument?: unknown }).PolicyDocument);
  }
  for (const resource of Object.values(template.findResources('AWS::IAM::Role'))) {
    const policies = (resource.Properties as { Policies?: Array<{ PolicyDocument?: unknown }> })
      .Policies;
    for (const policy of policies ?? []) {
      collect(policy.PolicyDocument);
    }
  }
  return statements;
}
