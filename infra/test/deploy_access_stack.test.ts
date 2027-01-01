import type { Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES } from '../lib/config';
import { DEPLOY_ROLE_NAME, DIFF_ROLE_NAME } from '../lib/stacks/deploy_access_stack';
import {
  allTemplates,
  STACK_KINDS,
  synthesise,
  TEST_ACCOUNT,
  TEST_HOSTED_ZONE_ID,
} from './test_app';

const { stacks } = synthesise();
const template = Template.fromStack(stacks.deployAccess);
const SUB = 'token.actions.githubusercontent.com:sub';
const AUD = 'token.actions.githubusercontent.com:aud';

function role(name: string): { Properties: Record<string, unknown> } {
  const roles = Object.values(
    template.findResources('AWS::IAM::Role', { Properties: { RoleName: name } }),
  );
  expect(roles).toHaveLength(1);
  return roles[0] as { Properties: Record<string, unknown> };
}

function trustStatement(name: string): Record<string, unknown> {
  const document = role(name).Properties['AssumeRolePolicyDocument'] as {
    Statement: Array<Record<string, unknown>>;
  };
  expect(document.Statement).toHaveLength(1);
  return document.Statement[0] as Record<string, unknown>;
}

function policyStatements(roleLogicalPrefix: string): Array<Record<string, unknown>> {
  return Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(([id]) => id.startsWith(roleLogicalPrefix))
    .flatMap(
      ([, policy]) =>
        (policy.Properties.PolicyDocument as { Statement: Array<Record<string, unknown>> })
          .Statement,
    );
}

describe('DeployAccessStack and the shared GitHub OIDC provider', () => {
  it('never creates, modifies or deletes an OIDC provider, in any stack', () => {
    for (const each of allTemplates(stacks)) {
      expect(each.findResources('AWS::IAM::OIDCProvider')).toEqual({});
      expect(each.findResources('Custom::AWSCDKOpenIdConnectProvider')).toEqual({});
    }
  });

  it('only imports the provider, building its ARN from the stack account', () => {
    const serialised = JSON.stringify(template.toJSON());
    expect(serialised).toContain('oidc-provider/token.actions.githubusercontent.com');
    expect(serialised).not.toContain('iam:CreateOpenIDConnectProvider');
    expect(serialised).not.toContain('iam:DeleteOpenIDConnectProvider');
    expect(serialised).not.toContain('iam:UpdateOpenIDConnectProviderThumbprint');
  });

  it('accepts an explicit provider ARN override', () => {
    const arn = `arn:aws:iam::${TEST_ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`;
    const overridden = Template.fromStack(
      synthesise({ githubOidcProviderArn: arn }).stacks.deployAccess,
    );
    expect(JSON.stringify(overridden.toJSON())).toContain(arn);
  });

  it('creates exactly the deploy and diff roles', () => {
    template.resourceCountIs('AWS::IAM::Role', 2);
    role(DEPLOY_ROLE_NAME);
    role(DIFF_ROLE_NAME);
  });
});

describe('demandpro-github-deploy trust policy', () => {
  it('is assumed with web identity only, for the sts audience', () => {
    const trust = trustStatement(DEPLOY_ROLE_NAME);
    expect(trust['Action']).toBe('sts:AssumeRoleWithWebIdentity');
    expect(trust['Effect']).toBe('Allow');
    expect(JSON.stringify(trust['Principal'])).toContain(
      'oidc-provider/token.actions.githubusercontent.com',
    );
    expect(trust['Condition']).toMatchObject({ StringEquals: { [AUD]: 'sts.amazonaws.com' } });
  });

  it('trusts only this repository, in GitHub immutable subject form: main and prod', () => {
    const condition = trustStatement(DEPLOY_ROLE_NAME)['Condition'] as {
      StringLike: Record<string, string[]>;
    };
    // The repository uses use_immutable_subject, so tokens carry the numeric owner and repo
    // IDs. The legacy repo:owner/repo form is never issued and must not be trusted.
    expect(condition.StringLike[SUB]).toEqual([
      'repo:rakeshsasidharan@16108001/demand-pro@1474105195:ref:refs/heads/main',
      'repo:rakeshsasidharan@16108001/demand-pro@1474105195:environment:prod',
    ]);
  });

  it('uses an explicit subject prefix when one is configured', () => {
    const other = synthesise({ githubSubjectPrefix: 'repo:example-org@1/other@2' });
    const json = JSON.stringify(Template.fromStack(other.stacks.deployAccess).toJSON());
    expect(json).toContain('repo:example-org@1/other@2:ref:refs/heads/main');
    expect(json).toContain('repo:example-org@1/other@2:pull_request');
    expect(json).not.toContain('16108001');
  });

  it('does not trust pull requests, other branches or wildcard subjects', () => {
    const serialised = JSON.stringify(trustStatement(DEPLOY_ROLE_NAME));
    expect(serialised).not.toContain('pull_request');
    expect(serialised).not.toContain('refs/heads/*');
    expect(serialised).not.toMatch(/repo:[^"]*\*/);
  });

  it('follows the configured repository', () => {
    const other = synthesise({ githubRepository: 'example-org/other-repo' });
    const json = JSON.stringify(Template.fromStack(other.stacks.deployAccess).toJSON());
    expect(json).toContain('repo:example-org/other-repo:ref:refs/heads/main');
    expect(json).not.toContain('rakeshsasidharan');
  });
});

describe('demandpro-github-deploy permissions', () => {
  const statements = policyStatements('DeployRole');
  const sid = (value: string): Record<string, unknown> => {
    const found = statements.find((statement) => statement['Sid'] === value);
    expect(found, value).toBeDefined();
    return found as Record<string, unknown>;
  };

  it('covers the region of every stack in the app, so no stack is undeployable', () => {
    const appStacks: Stack[] = [
      stacks.deployAccess,
      stacks.accountBudget,
      ...ENVIRONMENT_NAMES.flatMap((env) => {
        const each = stacks.environments[env];
        return STACK_KINDS.map((kind) => each[kind]);
      }),
    ];
    const regions = new Set(appStacks.map((stack) => stack.region));
    // A new region would also need `cdk bootstrap`; it must be a deliberate, reviewed change.
    expect([...regions].sort()).toEqual(['us-east-1', 'us-west-2']);
    const resources = JSON.stringify(sid('AssumeCdkBootstrapRoles')['Resource']);
    for (const region of regions) {
      expect(resources).toContain(`role/cdk-hnb659fds-deploy-role-${TEST_ACCOUNT}-${region}`);
    }
  });

  it('deploys through the CDK bootstrap roles of both regions, with the default qualifier', () => {
    const resources = sid('AssumeCdkBootstrapRoles')['Resource'] as string[];
    expect(sid('AssumeCdkBootstrapRoles')['Action']).toBe('sts:AssumeRole');
    expect(resources).toHaveLength(6);
    for (const kind of ['deploy', 'file-publishing', 'lookup']) {
      for (const region of ['us-west-2', 'us-east-1']) {
        expect(JSON.stringify(resources)).toContain(
          `role/cdk-hnb659fds-${kind}-role-${TEST_ACCOUNT}-${region}`,
        );
      }
    }
  });

  it('limits CloudFormation access to DemandPro-* stacks', () => {
    expect(JSON.stringify(sid('ReadDemandProStacks')['Resource'])).toContain('stack/DemandPro-*/*');
  });

  it('limits Lambda, S3 and Route 53 actions to DemandPro resources', () => {
    expect(JSON.stringify(sid('ManageDemandProFunctions')['Resource'])).toContain(
      'function:demandpro-*',
    );
    expect(JSON.stringify(sid('UploadWebAssets')['Resource'])).toContain(
      `demandpro-*-web-${TEST_ACCOUNT}`,
    );
    const dns = sid('ChangeDemandProDnsRecords');
    expect(JSON.stringify(dns['Resource'])).toContain(`hostedzone/${TEST_HOSTED_ZONE_ID}`);
    expect(dns['Condition']).toEqual({
      'ForAllValues:StringLike': {
        'route53:ChangeResourceRecordSetsNormalizedRecordNames': ['*demandpro.rpillai.dev'],
      },
    });
  });

  it('may delete published versions of DemandPro functions, never a function itself (#189)', () => {
    const prune = sid('PruneDemandProFunctionVersions');
    expect(prune['Action']).toBe('lambda:DeleteFunction');
    expect(JSON.stringify(prune['Resource'])).toContain('function:demandpro-*:*');
    const others = statements.filter(
      (statement) => statement['Sid'] !== 'PruneDemandProFunctionVersions',
    );
    for (const statement of others) {
      expect(JSON.stringify(statement['Action'])).not.toContain('lambda:DeleteFunction');
    }
    const manage = sid('ManageDemandProFunctions')['Action'] as string[];
    expect(manage).toEqual(
      expect.arrayContaining(['lambda:ListVersionsByFunction', 'lambda:ListAliases']),
    );
  });

  it('may read only the session public key parameters, to pin their version (#99)', () => {
    const statement = sid('ReadSessionPublicKeyVersion');
    expect(statement['Action']).toBe('ssm:GetParameter');
    const resource = JSON.stringify(statement['Resource']);
    expect(resource).toContain('parameter/demandpro/*/session-public-key');
    expect(resource).not.toMatch(/access|google|signing/);
  });

  it('reads and writes only the model and scenario partitions of the log table (#275)', () => {
    const leading = { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['MODEL', 'SCN#*'] } };
    const read = sid('ConvertModelReadLog');
    expect(read['Action']).toEqual(['dynamodb:GetItem', 'dynamodb:BatchGetItem', 'dynamodb:Query']);
    expect(read['Condition']).toEqual(leading);
    expect(JSON.stringify(read['Resource'])).toContain('table/demandpro-*-log');
    const write = sid('ConvertModelWriteLog');
    expect(write['Action']).toEqual([
      'dynamodb:PutItem',
      'dynamodb:UpdateItem',
      'dynamodb:ConditionCheckItem',
    ]);
    expect(write['Condition']).toEqual(leading);
    expect(JSON.stringify(write['Resource'])).toContain('table/demandpro-*-log');
    for (const statement of statements) {
      const actions = ([] as string[]).concat(statement['Action'] as string | string[]);
      expect(actions).not.toContain('dynamodb:Scan');
      for (const action of actions) expect(action).not.toMatch(/^dynamodb:\*$/);
    }
  });

  it('reads and writes only the model document prefix of the data bucket (#275)', () => {
    const documents = sid('ConvertModelDocuments');
    expect(documents['Action']).toEqual(['s3:GetObject', 's3:PutObject']);
    expect(JSON.stringify(documents['Resource'])).toContain(
      `:s3:::demandpro-*-data-${TEST_ACCOUNT}/models/*`,
    );
    const list = sid('ConvertModelListDocuments');
    expect(list['Action']).toBe('s3:ListBucket');
    expect(list['Condition']).toEqual({ StringLike: { 's3:prefix': ['models/*'] } });
  });

  it('does not grant IAM, wildcard actions or any statement without resource scoping', () => {
    for (const statement of statements) {
      const actions = ([] as string[]).concat(statement['Action'] as string | string[]);
      for (const action of actions) {
        expect(action).not.toMatch(/^(\*|iam:.*|[a-z0-9]+:\*)$/);
      }
      expect(statement['Resource']).not.toBe('*');
    }
  });
});

describe('demandpro-github-diff', () => {
  it('trusts only this repository for the pull_request subject', () => {
    const trust = trustStatement(DIFF_ROLE_NAME);
    expect(trust['Action']).toBe('sts:AssumeRoleWithWebIdentity');
    expect(trust['Condition']).toEqual({
      StringEquals: {
        [AUD]: 'sts.amazonaws.com',
        [SUB]: 'repo:rakeshsasidharan@16108001/demand-pro@1474105195:pull_request',
      },
    });
  });

  it('is read-only: no action can create, change or delete anything', () => {
    const statements = policyStatements('DiffRole');
    expect(statements.length).toBeGreaterThan(0);
    const actions = statements.flatMap((statement) =>
      ([] as string[]).concat(statement['Action'] as string | string[]),
    );
    for (const action of actions) {
      expect(action).toMatch(
        /^(sts:AssumeRole|ssm:GetParameter|cloudformation:(Describe|Get|List)[A-Za-z]*)$/,
      );
    }
    expect(actions).not.toContain('cloudformation:CreateStack');
    expect(actions).not.toContain('cloudformation:ExecuteChangeSet');
    expect(actions).not.toContain('lambda:InvokeFunction');
    expect(actions).not.toContain('s3:PutObject');
  });

  it('can assume only the CDK lookup roles, never the deploy or publishing roles', () => {
    const assume = policyStatements('DiffRole').find(
      (statement) => statement['Sid'] === 'AssumeCdkLookupRoles',
    );
    expect(assume?.['Resource']).toHaveLength(2);
    const serialised = JSON.stringify(assume);
    expect(serialised).toContain('cdk-hnb659fds-lookup-role');
    expect(serialised).not.toContain('deploy-role');
    expect(serialised).not.toContain('file-publishing-role');
  });

  it('has no managed policies attached', () => {
    expect(role(DIFF_ROLE_NAME).Properties).not.toHaveProperty('ManagedPolicyArns');
    expect(role(DEPLOY_ROLE_NAME).Properties).not.toHaveProperty('ManagedPolicyArns');
  });

  it('tags the stack as shared by all environments', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      RoleName: DIFF_ROLE_NAME,
      Tags: Match.arrayWith([{ Key: 'demandpro:environment', Value: 'shared' }]),
    });
  });
});
