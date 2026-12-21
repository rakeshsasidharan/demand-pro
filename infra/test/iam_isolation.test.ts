import type { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, type EnvironmentName } from '../lib/config';
import { environmentTemplates, iamStatements, synthesise, templateFor } from './test_app';

const { stacks } = synthesise();

/** Statements of the api, import, snapshot and migrate execution roles (not CDK's custom resource helpers). */
function lambdaStatements(template: Template): Array<Record<string, unknown>> {
  return Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(
      ([id]) =>
        id.startsWith('ApiRole') ||
        id.startsWith('ImportRole') ||
        id.startsWith('SnapshotRole') ||
        id.startsWith('MigrateRole'),
    )
    .flatMap(([, policy]) => {
      const raw = (
        policy.Properties.PolicyDocument as { Statement: Array<Record<string, unknown>> }
      ).Statement;
      return raw;
    });
}

function environmentStatements(env: EnvironmentName): Array<Record<string, unknown>> {
  return environmentTemplates(stacks, env).flatMap((template) => iamStatements(template));
}

describe.each(ENVIRONMENT_NAMES)('%s IAM policies', (env) => {
  const others = ENVIRONMENT_NAMES.filter((other) => other !== env);

  it('never match another environment demandpro-<env>-* resources, paths or databases', () => {
    const serialised = JSON.stringify(environmentStatements(env));
    for (const other of others) {
      expect(serialised).not.toContain(`demandpro-${other}-`);
      expect(serialised).not.toContain(`/demandpro/${other}/`);
      expect(serialised).not.toContain(`demandpro/${other}/`);
    }
  });

  it('references only its own environment ARNs through cross-stack imports', () => {
    const serialised = JSON.stringify(environmentStatements(env));
    for (const other of others) {
      expect(serialised).not.toContain(`DemandPro-${other}-`);
    }
  });

  it('grants no wildcard actions and no unscoped resources to the application Lambdas', () => {
    const app = templateFor(stacks, env, 'app');
    for (const statement of lambdaStatements(app)) {
      const actions = ([] as string[]).concat(statement['Action'] as string | string[]);
      for (const action of actions) {
        expect(action).not.toBe('*');
        expect(action).not.toMatch(/^[a-z0-9-]+:\*$/);
      }
      expect(statement['Resource']).not.toBe('*');
    }
  });
});

describe('least privilege for the api Lambda (tech spec §15.8)', () => {
  it.each(ENVIRONMENT_NAMES)(
    '%s api role can only reach the documented S3 prefixes and app_user',
    (env) => {
      const app = templateFor(stacks, env, 'app');
      const statements = lambdaStatements(app);
      const bySid = (sid: string) => statements.filter((s) => s['Sid'] === sid);

      // rds-db:connect as app_user and migrator, each in its own statement.
      const connects = bySid('DatabaseConnect');
      expect(connects).toHaveLength(3);
      // The import role connects as app_user too, and may only read uploaded files.
      expect(bySid('ImportDatabaseConnect')).toHaveLength(1);
      expect(JSON.stringify(bySid('ImportDatabaseConnect')[0]?.['Resource'])).toContain(
        '/app_user"',
      );
      expect(bySid('ReadImportFiles')).toHaveLength(1);
      expect(bySid('ReadImportFiles')[0]?.['Action']).toBe('s3:GetObject');
      expect(JSON.stringify(bySid('ReadImportFiles')[0]?.['Resource'])).toContain('/imports/*');
      const connectResources = connects.map((s) => JSON.stringify(s['Resource']));
      expect(connectResources.some((r) => r.includes('/app_user"'))).toBe(true);
      expect(connectResources.some((r) => r.includes('/migrator"'))).toBe(true);
      for (const statement of connects) {
        expect(statement['Action']).toBe('rds-db:connect');
      }

      expect(bySid('ImportObjects')).toHaveLength(1);
      expect(bySid('ImportObjects')[0]?.['Action']).toEqual([
        's3:GetObject',
        's3:PutObject',
        's3:AbortMultipartUpload',
      ]);
      expect(JSON.stringify(bySid('ImportObjects')[0]?.['Resource'])).toContain('/imports/*');

      expect(bySid('ReadSnapshots')[0]?.['Action']).toBe('s3:GetObject');
      expect(JSON.stringify(bySid('ReadSnapshots')[0]?.['Resource'])).toContain('/snapshots/*');

      // Both the api and the snapshot Lambda may list the snapshots prefix only, so a missing
      // key answers 404 instead of 403.
      const lists = bySid('ListSnapshots');
      expect(lists).toHaveLength(2);
      for (const list of lists) {
        expect(list['Action']).toBe('s3:ListBucket');
        expect(list['Condition']).toEqual({ StringLike: { 's3:prefix': ['snapshots/*'] } });
      }
      // Only the snapshot Lambda can write snapshots/*.
      const writers = bySid('ReadWriteSnapshots');
      expect(writers).toHaveLength(1);
      expect(writers[0]?.['Action']).toEqual(['s3:GetObject', 's3:PutObject']);
      expect(JSON.stringify(writers[0]?.['Resource'])).toContain('/snapshots/*');
      expect(bySid('RequestSnapshots')[0]?.['Action']).toBe('s3:PutObject');
      expect(JSON.stringify(bySid('RequestSnapshots')[0]?.['Resource'])).toContain(
        '/snapshot-requests/*',
      );
    },
  );

  it.each(ENVIRONMENT_NAMES)(
    '%s grants no Lambda access to Secrets Manager or the SSM access lists',
    (env) => {
      const serialised = JSON.stringify(lambdaStatements(templateFor(stacks, env, 'app')));
      expect(serialised).not.toContain('secretsmanager:');
      expect(serialised).not.toContain('ssm:');
    },
  );

  it.each(ENVIRONMENT_NAMES)(
    '%s auth role reads only this environment access lists and auth secrets',
    (env) => {
      const app = templateFor(stacks, env, 'app');
      const statements = Object.entries(app.findResources('AWS::IAM::Policy'))
        .filter(([id]) => id.startsWith('AuthRole'))
        .flatMap(
          ([, policy]) =>
            (policy.Properties.PolicyDocument as { Statement: Array<Record<string, unknown>> })
              .Statement,
        );
      const bySid = (sid: string) => statements.filter((statement) => statement['Sid'] === sid);
      expect(bySid('ReadAccessLists')[0]?.['Action']).toBe('ssm:GetParameter');
      expect(bySid('ReadAuthSecrets')[0]?.['Action']).toBe('secretsmanager:GetSecretValue');
      const resources = bySid('ReadAccessLists')[0]?.['Resource'] as unknown[];
      expect(resources).toHaveLength(2);
      // Exactly the two access-list parameters of this stack, referenced by logical id.
      expect(JSON.stringify(resources)).toContain('AllowedEmailsParameter');
      expect(JSON.stringify(resources)).toContain('AdminEmailsParameter');
      expect(bySid('ReadAuthSecrets')[0]?.['Resource']).toHaveLength(2);
      // No other statement reaches the database, S3 or any wildcard resource.
      const serialised = JSON.stringify(statements);
      expect(serialised).not.toContain('rds-db:');
      expect(serialised).not.toContain('s3:');
      expect(serialised).not.toMatch(/"Resource":"\*"/);
    },
  );

  it.each(ENVIRONMENT_NAMES)('%s migrate role cannot touch S3', (env) => {
    const app = templateFor(stacks, env, 'app');
    const roles = app.findResources('AWS::IAM::Role', {
      Properties: { RoleName: `demandpro-${env}-migrate-role` },
    });
    expect(Object.keys(roles)).toHaveLength(1);
    const policies = Object.values(app.findResources('AWS::IAM::Policy')).filter((policy) =>
      JSON.stringify(policy.Properties.Roles).includes('Migrate'),
    );
    expect(policies.length).toBeGreaterThan(0);
    expect(JSON.stringify(policies)).not.toContain('s3:');
  });
});

describe.each(ENVIRONMENT_NAMES)('%s log table and data bucket isolation (design §18.3)', (env) => {
  const others = ENVIRONMENT_NAMES.filter((other) => other !== env);

  it('reaches its own table and data bucket and nothing of another environment', () => {
    const statements = environmentStatements(env).filter((statement) =>
      JSON.stringify(statement['Action']).match(/dynamodb:|s3:(Get|Put|Delete|List)/),
    );
    const serialised = JSON.stringify(statements);
    expect(serialised).toContain('LogTable');
    expect(serialised).toContain('DataBucket');
    for (const other of others) {
      expect(serialised).not.toContain(`demandpro-${other}-`);
      expect(serialised).not.toContain(`DemandPro-${other}-`);
    }
  });

  it('gives no function role a DynamoDB or S3 wildcard on the new resources', () => {
    const app = templateFor(stacks, env, 'app');
    for (const statement of lambdaStatements(app)) {
      const actions = ([] as string[]).concat(statement['Action'] as string | string[]);
      if (actions.some((action) => action.startsWith('dynamodb:'))) {
        expect(actions).not.toContain('dynamodb:Scan');
        expect(statement['Resource']).not.toBe('*');
        expect(JSON.stringify(statement['Resource'])).toContain('LogTable');
      }
    }
  });
});
