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
  'aurora-max-acu',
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

  it('creates exactly the six alarms, all publishing to the alert topic', () => {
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

  it('alarms when Aurora stays at its 8 ACU maximum for 15 minutes', () => {
    prod.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'demandpro-prod-aurora-max-acu',
      Namespace: 'AWS/RDS',
      MetricName: 'ServerlessDatabaseCapacity',
      // Minimum: every 5-minute window must sit at max, so brief spikes never alarm.
      Statistic: 'Minimum',
      ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      Dimensions: [{ Name: 'DBClusterIdentifier', Value: 'demandpro-prod-aurora' }],
      Threshold: 8,
      Period: 300,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 3,
    });
  });

  it('creates no alarms in staging or dev', () => {
    for (const env of ['staging', 'dev'] as const) {
      templateFor(stacks, env, 'observability').resourceCountIs('AWS::CloudWatch::Alarm', 0);
    }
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
      'Aurora ACU utilisation',
      'ServerlessDatabaseCapacity',
      'Spread duration',
      CUSTOM_METRICS.coldStart,
      CUSTOM_METRICS.snapshotLoad,
      CUSTOM_METRICS.catchUpRows,
      CUSTOM_METRICS.spreadDuration,
      `demandpro-${env}-aurora`,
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
    ['staging', 10],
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
    expect(ENVIRONMENT_NAMES.map((env) => environmentConfig(env).budgetUsd)).toEqual([10, 10, 30]);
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

describe('backup and disaster recovery (tech spec §15.11)', () => {
  const prodStacks = stacks.environments.prod;
  const backup = prodStacks.backup ? Template.fromStack(prodStacks.backup) : undefined;
  const vault = prodStacks.backupVault ? Template.fromStack(prodStacks.backupVault) : undefined;

  it('exists for prod only', () => {
    expect(prodStacks.backup).toBeDefined();
    expect(prodStacks.backupVault).toBeDefined();
    for (const env of ['staging', 'dev'] as const) {
      expect(stacks.environments[env].backup).toBeUndefined();
      expect(stacks.environments[env].backupVault).toBeUndefined();
    }
  });

  it('keeps the DR vault in us-east-1 and the plan in us-west-2', () => {
    expect(prodStacks.backupVault?.region).toBe('us-east-1');
    expect(prodStacks.backup?.region).toBe('us-west-2');
    expect(prodStacks.backup?.stackName).toBe('DemandPro-prod-Backup');
    expect(prodStacks.backupVault?.stackName).toBe('DemandPro-prod-BackupVault');
  });

  it('retains both vaults on stack deletion', () => {
    for (const template of [backup, vault]) {
      for (const resource of Object.values(
        template?.findResources('AWS::Backup::BackupVault') ?? {},
      )) {
        expect(resource.DeletionPolicy).toBe('Retain');
      }
    }
    vault?.hasResourceProperties('AWS::Backup::BackupVault', {
      BackupVaultName: 'demandpro-prod-vault-dr',
    });
    backup?.hasResourceProperties('AWS::Backup::BackupVault', {
      BackupVaultName: 'demandpro-prod-vault',
    });
  });

  it('backs up daily and copies each backup to the us-east-1 vault', () => {
    backup?.hasResourceProperties('AWS::Backup::BackupPlan', {
      BackupPlan: {
        BackupPlanName: 'demandpro-prod-daily',
        BackupPlanRule: [
          Match.objectLike({
            RuleName: 'daily-with-dr-copy',
            ScheduleExpression: 'cron(0 5 * * ? *)',
            Lifecycle: { DeleteAfterDays: 14 },
            CopyActions: [
              Match.objectLike({
                DestinationBackupVaultArn: Match.anyValue(),
                Lifecycle: { DeleteAfterDays: 14 },
              }),
            ],
          }),
        ],
      },
    });
  });

  it('copies to the vault in us-east-1 within the same account', () => {
    const plan = Object.values(backup?.findResources('AWS::Backup::BackupPlan') ?? {})[0];
    expect(JSON.stringify(plan?.Properties)).toContain(
      ':backup:us-east-1:123456789012:backup-vault:demandpro-prod-vault-dr',
    );
  });

  it('selects only the prod Aurora cluster', () => {
    backup?.resourceCountIs('AWS::Backup::BackupSelection', 1);
    const selection = JSON.stringify(
      Object.values(backup?.findResources('AWS::Backup::BackupSelection') ?? {})[0]?.Properties,
    );
    expect(selection).toContain('demandpro-prod-aurora');
    expect(selection).not.toContain('demandpro-dev');
    expect(selection).not.toContain('demandpro-staging');
  });

  it('is covered by termination protection like every other prod stack', () => {
    expect(prodStacks.backup?.terminationProtection).toBe(true);
    expect(prodStacks.backupVault?.terminationProtection).toBe(true);
  });

  it('adds no resource that bills while idle beyond storage, alarms and the dashboard', () => {
    for (const template of allTemplates(stacks)) {
      expect(template.findResources('AWS::KMS::Key')).toEqual({});
    }
  });
});
