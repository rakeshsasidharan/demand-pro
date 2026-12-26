import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { DR_REGION, ENVIRONMENT_NAMES } from '../lib/config';
import { synthesise, TEST_ACCOUNT, templateFor } from './test_app';

const { stacks } = synthesise({ alertEmail: 'alerts@example.com' });

describe.each(ENVIRONMENT_NAMES)('%s DR bundle (design §7.4)', (env) => {
  const app = templateFor(stacks, env, 'app');
  const bucketStack = stacks.environments[env].drBucket;

  it('has its bucket in the DR region, private and encrypted, named from the account', () => {
    expect(bucketStack.region).toBe(DR_REGION);
    const bucket = bucketStack.node.tryFindChild('DrBucket');
    expect(bucket).toBeDefined();
    const template = templateFor(stacks, env, 'drBucket');
    template.hasResourceProperties('AWS::S3::Bucket', {
      BucketName: `demandpro-${env}-dr-${TEST_ACCOUNT}`,
      BucketEncryption: Match.anyValue(),
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    // The workflow prunes the bucket itself: nothing here expires objects by age.
    const [resource] = Object.values(template.findResources('AWS::S3::Bucket'));
    const rules = (resource?.Properties.LifecycleConfiguration?.Rules ?? []) as Array<
      Record<string, unknown>
    >;
    expect(rules.filter((rule) => 'ExpirationInDays' in rule)).toEqual([]);
  });

  it('retains the bucket of prod and lets dev go', () => {
    const [resource] = Object.values(
      templateFor(stacks, env, 'drBucket').findResources('AWS::S3::Bucket'),
    );
    expect(resource?.DeletionPolicy).toBe(env === 'prod' ? 'Retain' : 'Delete');
  });

  it('runs the bundle daily from a state machine that skips, exports, waits and finishes', () => {
    app.hasResourceProperties('AWS::Events::Rule', {
      Name: `demandpro-${env}-dr-bundle-daily`,
      ScheduleExpression: 'cron(23 10 * * ? *)',
    });
    app.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineName: `demandpro-${env}-dr-bundle`,
    });
    const [machine] = Object.values(app.findResources('AWS::StepFunctions::StateMachine'));
    const definition = JSON.stringify(machine?.Properties.DefinitionString);
    for (const state of [
      'DrCheck',
      'DrMoved',
      'DrIdleDay',
      'DrStartExport',
      'DrWaitForExport',
      'DrDescribeExport',
      'DrFinish',
    ]) {
      expect(definition, state).toContain(state);
    }
    expect(definition).toContain('exportTableToPointInTime');
    expect(definition).toContain('FULL_EXPORT');
    expect(definition).toContain('DYNAMODB_JSON');
  });

  it('runs its steps in a function outside the VPC that names both buckets and the table', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-dr-bundle`,
      Environment: {
        Variables: {
          LOG_TABLE_NAME: Match.anyValue(),
          DATA_BUCKET: Match.anyValue(),
          DR_BUCKET: `demandpro-${env}-dr-${TEST_ACCOUNT}`,
          DR_REGION: DR_REGION,
        },
      },
      VpcConfig: Match.absent(),
    });
  });

  it('lets the state machine export the table and write the export, and nothing wider', () => {
    const policies = Object.values(app.findResources('AWS::IAM::Policy')) as Array<{
      Properties: {
        Roles: unknown[];
        PolicyDocument: { Statement: Array<Record<string, unknown>> };
      };
    }>;
    const machine = policies.find((policy) =>
      JSON.stringify(policy.Properties.Roles).includes('DrBundleMachine'),
    );
    const text = JSON.stringify(machine?.Properties.PolicyDocument);
    expect(text.toLowerCase()).toContain('dynamodb:exporttabletopointintime');
    expect(text.toLowerCase()).toContain('dynamodb:describeexport');
    expect(text).toContain('s3:PutObject');
    expect(text).not.toMatch(/dynamodb:(put|update|delete|scan)/i);
  });
});
