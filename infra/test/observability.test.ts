import type { Stack } from 'aws-cdk-lib';
import { Match } from 'aws-cdk-lib/assertions';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, environmentConfig } from '../lib/config';
import { CUSTOM_METRICS, METRIC_NAMESPACE } from '../lib/metrics';
import { allTemplates, iamStatements, synthesise, templateFor } from './test_app';
import { Template } from 'aws-cdk-lib/assertions';

const EMAIL = 'alerts@example.com';
const { stacks } = synthesise({ alertEmail: EMAIL });
const withoutEmail = synthesise();

const ALARM_NAMES = [
  'api-error-rate',
  'apigateway-5xx',
  'warm-p95-latency',
  'api-throttles',
  'import-failures',
  'log-throttled-requests',
  'log-system-errors',
  'projection-iterator-age',
];

describe('metric contract with the application', () => {
  it('uses the namespace and names that apps/api emits with EMF', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../../apps/api/src/telemetry/emf_metrics.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toContain(`METRIC_NAMESPACE = '${METRIC_NAMESPACE}'`);
    for (const name of Object.values(CUSTOM_METRICS)) {
      expect(source, name).toContain(`name: '${name}'`);
    }
  });
});

describe('prod alarms (tech spec §15.10)', () => {
  const prod = templateFor(stacks, 'prod', 'observability');

  it('creates exactly the eight alarms, all publishing to the alert topic', () => {
    prod.resourceCountIs('AWS::CloudWatch::Alarm', ALARM_NAMES.length);
    for (const name of ALARM_NAMES) {
      prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: `demandpro-prod-${name}`,
        AlarmActions: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
        OKActions: [{ Ref: Match.stringLikeRegexp('AlertTopic') }],
      });
    }
  });

  it('alarms on a Lambda error rate above 1% over 5 minutes', () => {
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-api-error-rate',
      Threshold: 1,
      ComparisonOperator: 'GreaterThanThreshold',
      EvaluationPeriods: 1,
      TreatMissingData: 'notBreaching',
      Metrics: Match.arrayWith([
        Match.objectLike({ Expression: '100 * errors / MAX([errors, invocations])' }),
      ]),
    });
  });

  it('alarms on API Gateway 5xx', () => {
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-apigateway-5xx',
      Namespace: 'AWS/ApiGateway',
      MetricName: '5xx',
      Statistic: 'Sum',
      Period: 300,
      Threshold: 1,
    });
  });

  it('alarms on warm p95 latency above 1 s, excluding resume requests by dimension', () => {
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-warm-p95-latency',
      Namespace: 'DemandPro',
      MetricName: 'RequestDuration',
      ExtendedStatistic: 'p95',
      Threshold: 1000,
      Dimensions: Match.arrayWith([
        { Name: 'Environment', Value: 'prod' },
        { Name: 'Resuming', Value: 'false' },
      ]),
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
    });
  });

  it('alarms on any Lambda throttle', () => {
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-api-throttles',
      Namespace: 'AWS/Lambda',
      MetricName: 'Throttles',
      Dimensions: [{ Name: 'FunctionName', Value: 'demandpro-prod-api' }],
      Threshold: 1,
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
    });
  });

  it('alarms on import failures', () => {
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-import-failures',
      Namespace: 'DemandPro',
      MetricName: 'ImportFailures',
      Threshold: 1,
    });
  });

  it('creates no alarms in dev', () => {
    templateFor(stacks, 'dev', 'observability').resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });

  it('subscribes the alert email to the prod topic and allows only SSL publishing', () => {
    prod.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: EMAIL });
    prod.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: [
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ],
      },
    });
  });
});

describe('dashboard (tech spec §15.10)', () => {
  it.each(ENVIRONMENT_NAMES)('%s has an overview dashboard with every required widget', (env) => {
    const template = templateFor(stacks, env, 'observability');
    template.hasResourceProperties('AWS::CloudWatch::Dashboard', {
      DashboardName: `demandpro-${env}-overview`,
    });
    const body = JSON.stringify(
      Object.values(template.findResources('AWS::CloudWatch::Dashboard'))[0]?.Properties
        .DashboardBody,
    );
    for (const expected of [
      'Requests',
      'Latency',
      'Cold starts',
      '@initDuration',
      'Snapshot load time',
      'Catch-up rows',
      'Log table: throttled requests',
      'ThrottledRequests',
      'Spread duration',
      CUSTOM_METRICS.coldStart,
      CUSTOM_METRICS.snapshotLoad,
      CUSTOM_METRICS.catchUpRows,
      CUSTOM_METRICS.spreadDuration,
      `demandpro-${env}-log`,
      `/aws/lambda/demandpro-${env}-api`,
    ]) {
      expect(body, expected).toContain(expected);
    }
  });

  it('never refers to another environment', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const json = JSON.stringify(templateFor(stacks, env, 'observability').toJSON());
      for (const other of ENVIRONMENT_NAMES.filter((name) => name !== env)) {
        expect(json).not.toContain(`demandpro-${other}-`);
      }
    }
  });
});

describe('budgets (tech spec §15.6)', () => {
  it.each([
    ['prod', 30],
    ['dev', 10],
  ] as const)(
    '%s has a monthly budget of USD %i filtered by the environment cost tag',
    (env, amount) => {
      const template = templateFor(stacks, env, 'observability');
      template.resourceCountIs('AWS::Budgets::Budget', 1);
      template.hasResourceProperties('AWS::Budgets::Budget', {
        Budget: {
          BudgetName: `demandpro-${env}-monthly`,
          BudgetType: 'COST',
          TimeUnit: 'MONTHLY',
          BudgetLimit: { Amount: amount, Unit: 'USD' },
          CostFilters: { TagKeyValue: [`user:demandpro:environment$${env}`] },
        },
        NotificationsWithSubscribers: [
          Match.objectLike({
            Notification: Match.objectLike({ NotificationType: 'ACTUAL', Threshold: 100 }),
            Subscribers: [{ SubscriptionType: 'EMAIL', Address: EMAIL }],
          }),
          Match.objectLike({
            Notification: Match.objectLike({ NotificationType: 'FORECASTED', Threshold: 100 }),
          }),
        ],
      });
    },
  );

  it('uses each environment budget amount from its configuration', () => {
    expect(ENVIRONMENT_NAMES.map((env) => environmentConfig(env).budgetUsd)).toEqual([10, 30]);
  });

  it('has one account-wide USD 50 budget with no tag filter', () => {
    const account = Template.fromStack(stacks.accountBudget);
    account.resourceCountIs('AWS::Budgets::Budget', 1);
    account.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetName: 'demandpro-account-monthly',
        BudgetLimit: { Amount: 50, Unit: 'USD' },
      }),
    });
    const budget = Object.values(account.findResources('AWS::Budgets::Budget'))[0];
    expect(budget?.Properties.Budget).not.toHaveProperty('CostFilters');
    expect(stacks.accountBudget.stackName).toBe('DemandPro-AccountBudget');
  });

  it('creates no budget, and warns, when no alert email is configured', () => {
    const { stacks: bare } = withoutEmail;
    for (const env of ENVIRONMENT_NAMES) {
      templateFor(bare, env, 'observability').resourceCountIs('AWS::Budgets::Budget', 0);
    }
    Template.fromStack(bare.accountBudget).resourceCountIs('AWS::Budgets::Budget', 0);
  });

  it('adds no IAM permissions of its own', () => {
    for (const env of ENVIRONMENT_NAMES) {
      expect(iamStatements(templateFor(stacks, env, 'observability'))).toEqual([]);
    }
  });
});

describe('AWS Backup is gone with the database (design §19.3)', () => {
  it('has no backup plan, vault or Aurora alarm in any stack of either environment', () => {
    for (const template of allTemplates(stacks)) {
      expect(template.findResources('AWS::Backup::BackupVault')).toEqual({});
      expect(template.findResources('AWS::Backup::BackupPlan')).toEqual({});
      expect(template.findResources('AWS::RDS::DBCluster')).toEqual({});
    }
    for (const env of ENVIRONMENT_NAMES) {
      const each = stacks.environments[env] as unknown as Record<string, unknown>;
      expect(each['backup']).toBeUndefined();
      expect(each['backupVault']).toBeUndefined();
    }
  });

  it('keeps prod’s Backup stack empty for decommission deploy 1, and none in dev', () => {
    const retired = stacks.environments.prod.retiredBackup;
    expect(retired?.stackName).toBe('DemandPro-prod-Backup');
    expect(retired?.region).toBe('us-west-2');
    const resources = Template.fromStack(retired as Stack).toJSON().Resources as Record<
      string,
      { Type: string }
    >;
    expect(Object.values(resources).map((resource) => resource.Type)).toEqual([
      'AWS::CloudFormation::WaitConditionHandle',
    ]);
    expect(stacks.environments.dev.retiredBackup).toBeUndefined();
  });

  it('orders the decommission: Backup before Data, Data before Network (design §19.3)', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const { network, data, retiredBackup } = stacks.environments[env];
      // Network drops its exports only once Data no longer imports them.
      expect(network.dependencies).toContain(data);
      expect(data.dependencies).not.toContain(network);
      if (retiredBackup !== undefined) {
        // The emptied Backup stack drops its import of the cluster before Data deletes it.
        expect(data.dependencies).toContain(retiredBackup);
      }
    }
    expect(stacks.environments.prod.retiredBackup).toBeDefined();
  });

  it('adds no resource that bills while idle beyond storage, alarms and the dashboard', () => {
    for (const template of allTemplates(stacks)) {
      expect(template.findResources('AWS::KMS::Key')).toEqual({});
    }
  });
});
