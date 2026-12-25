import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES } from '../lib/config';
import { synthesise, templateFor } from './test_app';

const { stacks } = synthesise({ alertEmail: 'alerts@example.com' });

type Policy = { Properties: { Roles: unknown[]; PolicyDocument: { Statement: unknown[] } } };

describe.each(ENVIRONMENT_NAMES)('%s projection consumer (design §5.6)', (env) => {
  const app = templateFor(stacks, env, 'app');

  it('is a function outside the VPC with the table and bucket names, behind a live alias', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-projection`,
      Environment: {
        Variables: { LOG_TABLE_NAME: Match.anyValue(), DATA_BUCKET: Match.anyValue() },
      },
      VpcConfig: Match.absent(),
    });
    const aliases = Object.keys(app.findResources('AWS::Lambda::Alias')).filter((id) =>
      id.startsWith('Projection'),
    );
    expect(aliases).toHaveLength(1);
  });

  it('reads the table stream through the live alias and reports batch item failures', () => {
    app.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      EventSourceArn: Match.anyValue(),
      StartingPosition: 'TRIM_HORIZON',
      BatchSize: 100,
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      BisectBatchOnFunctionError: true,
      MaximumRetryAttempts: 10,
    });
    const mappings = Object.values(app.findResources('AWS::Lambda::EventSourceMapping'));
    expect(mappings).toHaveLength(1);
    expect(JSON.stringify(mappings[0])).toContain('StreamArn');
  });

  it('is the only role that can write the audit trail or the model log', () => {
    const writers = Object.values(app.findResources('AWS::IAM::Policy') as Record<string, Policy>)
      .filter((policy) =>
        (policy.Properties.PolicyDocument.Statement as Array<Record<string, unknown>>).some(
          (statement) => {
            const text = JSON.stringify(statement);
            return (
              /dynamodb:(Put|Update|BatchWrite)/.test(text) &&
              (text.includes('AUDIT#*') || text.includes('MODELLOG'))
            );
          },
        ),
      )
      .map((policy) => JSON.stringify(policy.Properties.Roles));
    expect(writers).toHaveLength(1);
    expect(writers[0]).toContain('Projection');
  });

  it('gives the API role no write to AUDIT# or MODELLOG', () => {
    const policies = Object.values(
      app.findResources('AWS::IAM::Policy') as Record<string, Policy>,
    ).filter((policy) => JSON.stringify(policy.Properties.Roles).includes('Api'));
    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies) {
      const statements = policy.Properties.PolicyDocument.Statement as Array<
        Record<string, unknown>
      >;
      for (const statement of statements) {
        const text = JSON.stringify(statement);
        if (/dynamodb:(Put|Update|BatchWrite)/.test(text)) {
          expect(text).not.toContain('AUDIT#');
          expect(text).not.toContain('MODELLOG');
        }
      }
    }
  });
});

describe('the projection alarm', () => {
  it('watches IteratorAge in prod', () => {
    templateFor(stacks, 'prod', 'observability').hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-projection-iterator-age',
      MetricName: 'IteratorAge',
      Namespace: 'AWS/Lambda',
      Threshold: 300000,
    });
  });
});
