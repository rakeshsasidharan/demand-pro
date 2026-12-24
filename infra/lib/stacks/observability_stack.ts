import { Annotations, CfnOutput, Duration, Stack, type StackProps } from 'aws-cdk-lib';
import {
  Alarm,
  ComparisonOperator,
  Dashboard,
  GraphWidget,
  LogQueryVisualizationType,
  LogQueryWidget,
  MathExpression,
  Metric,
  SingleValueWidget,
  TextWidget,
  TreatMissingData,
  type IWidget,
} from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { ENVIRONMENT_TAG, namePrefix, type EnvironmentConfig, type InfraSettings } from '../config';
import {
  CUSTOM_METRICS,
  ERROR_RATE_THRESHOLD_PERCENT,
  METRIC_NAMESPACE,
  WARM_P95_THRESHOLD_MS,
} from '../metrics';

export interface ObservabilityStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly settings: InfraSettings;
  readonly apiFunctionName: string;
  readonly httpApiId: string;
  readonly clusterIdentifier: string;
  /** Name of the DynamoDB log table (`demandpro-<env>-log`, or the restored table). */
  readonly logTableName: string;
}

const FIVE_MINUTES = Duration.minutes(5);

/**
 * Dashboard, prod alarms and the environment's cost budget (tech spec §15.6, §15.10).
 * Custom metrics come from the Lambdas as Embedded Metric Format log lines, so in-VPC
 * functions never need a CloudWatch endpoint.
 */
export class ObservabilityStack extends Stack {
  public readonly alertTopic: Topic;
  public readonly dashboard: Dashboard;
  public readonly alarms: Alarm[] = [];

  public constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { environment, settings } = props;
    const prefix = namePrefix(environment.name);

    this.alertTopic = new Topic(this, 'AlertTopic', {
      topicName: `${prefix}alerts`,
      displayName: `DemandPro ${environment.name} alerts`,
      enforceSSL: true,
    });
    if (settings.alertEmail !== undefined) {
      this.alertTopic.addSubscription(new EmailSubscription(settings.alertEmail));
    }

    const custom = (
      metricName: string,
      statistic: string,
      dimensions: Record<string, string> = {},
    ): Metric =>
      new Metric({
        namespace: METRIC_NAMESPACE,
        metricName,
        dimensionsMap: { Environment: environment.name, ...dimensions },
        statistic,
        period: FIVE_MINUTES,
      });
    const lambdaMetric = (metricName: string, statistic: string): Metric =>
      new Metric({
        namespace: 'AWS/Lambda',
        metricName,
        dimensionsMap: { FunctionName: props.apiFunctionName },
        statistic,
        period: FIVE_MINUTES,
      });
    const apiGatewayMetric = (metricName: string, statistic: string): Metric =>
      new Metric({
        namespace: 'AWS/ApiGateway',
        metricName,
        dimensionsMap: { ApiId: props.httpApiId },
        statistic,
        period: FIVE_MINUTES,
      });
    const auroraMetric = (metricName: string, statistic: string): Metric =>
      new Metric({
        namespace: 'AWS/RDS',
        metricName,
        dimensionsMap: { DBClusterIdentifier: props.clusterIdentifier },
        statistic,
        period: FIVE_MINUTES,
      });

    const warmRequestDuration = (statistic: string): Metric =>
      custom(CUSTOM_METRICS.requestDuration, statistic, { Resuming: 'false' });
    // Minimum, not Maximum: the alarm means Aurora stayed at max for the whole 15 minutes,
    // so a brief spike to max inside each 5-minute window must not page anyone.
    const acuFloor = auroraMetric('ServerlessDatabaseCapacity', 'Minimum');

    this.dashboard = this.buildDashboard(props, {
      custom,
      lambdaMetric,
      apiGatewayMetric,
      auroraMetric,
      warmRequestDuration,
    });

    if (environment.name === 'prod') {
      this.addProdAlarms(props, {
        custom,
        lambdaMetric,
        apiGatewayMetric,
        warmRequestDuration,
        acuFloor,
        dynamoOperations: (name) => this.dynamoOperations(props.logTableName, name),
      });
    }
    this.addBudget(props);

    new CfnOutput(this, 'AlertTopicArn', { value: this.alertTopic.topicArn });
    new CfnOutput(this, 'DashboardName', { value: this.dashboard.dashboardName });
  }

  private buildDashboard(
    props: ObservabilityStackProps,
    m: {
      custom: (name: string, statistic: string, dims?: Record<string, string>) => Metric;
      lambdaMetric: (name: string, statistic: string) => Metric;
      apiGatewayMetric: (name: string, statistic: string) => Metric;
      auroraMetric: (name: string, statistic: string) => Metric;
      warmRequestDuration: (statistic: string) => Metric;
    },
  ): Dashboard {
    const { environment } = props;
    const prefix = namePrefix(environment.name);
    const width = 12;
    const widgets: IWidget[][] = [
      [
        new TextWidget({
          markdown: `# DemandPro ${environment.name}\nAurora pauses show as 0 ACU; a resume is the first non-zero point after a gap.`,
          width: 24,
          height: 2,
        }),
      ],
      [
        new GraphWidget({
          title: 'Requests',
          width,
          left: [m.apiGatewayMetric('Count', 'Sum')],
          right: [m.apiGatewayMetric('5xx', 'Sum'), m.apiGatewayMetric('4xx', 'Sum')],
        }),
        new GraphWidget({
          title: 'Latency: warm requests and API Gateway (ms)',
          width,
          left: [
            m.warmRequestDuration('p50'),
            m.warmRequestDuration('p95'),
            m.warmRequestDuration('Maximum'),
          ],
          right: [m.apiGatewayMetric('Latency', 'p95')],
          leftAnnotations: [{ value: WARM_P95_THRESHOLD_MS, label: 'warm p95 alarm' }],
        }),
      ],
      [
        new GraphWidget({
          title: 'Cold starts',
          width,
          left: [m.custom(CUSTOM_METRICS.coldStart, 'Sum')],
          right: [m.lambdaMetric('Throttles', 'Sum'), m.lambdaMetric('Errors', 'Sum')],
        }),
        new LogQueryWidget({
          title: 'Cold start InitDuration (ms)',
          width,
          logGroupNames: [`/aws/lambda/${prefix}api`],
          view: LogQueryVisualizationType.TABLE,
          queryLines: [
            'filter @type = "REPORT" and ispresent(@initDuration)',
            'stats count(*) as coldStarts, avg(@initDuration) as avgInit, max(@initDuration) as maxInit by bin(1h)',
            'sort @timestamp desc',
          ],
        }),
      ],
      [
        new GraphWidget({
          title: 'Snapshot load time (ms)',
          width,
          left: [
            m.custom(CUSTOM_METRICS.snapshotLoad, 'Average'),
            m.custom(CUSTOM_METRICS.snapshotLoad, 'Maximum'),
          ],
        }),
        new GraphWidget({
          title: 'Catch-up rows per instance',
          width,
          left: [
            m.custom(CUSTOM_METRICS.catchUpRows, 'Average'),
            m.custom(CUSTOM_METRICS.catchUpRows, 'Maximum'),
          ],
        }),
      ],
      [
        new GraphWidget({
          title: 'Aurora ACU utilisation',
          width,
          left: [m.auroraMetric('ServerlessDatabaseCapacity', 'Maximum')],
          right: [m.auroraMetric('DatabaseConnections', 'Maximum')],
          leftAnnotations: [{ value: environment.aurora.maxAcu, label: 'max ACU' }],
        }),
        new GraphWidget({
          title: 'Spread duration (ms)',
          width,
          left: [
            m.custom(CUSTOM_METRICS.spreadDuration, 'p50'),
            m.custom(CUSTOM_METRICS.spreadDuration, 'p95'),
            m.custom(CUSTOM_METRICS.spreadDuration, 'Maximum'),
          ],
        }),
      ],
      [
        new SingleValueWidget({
          title: 'Import failures (24 h)',
          width: 6,
          metrics: [
            m.custom(CUSTOM_METRICS.importFailures, 'Sum').with({ period: Duration.days(1) }),
          ],
        }),
        new SingleValueWidget({
          title: 'Lambda throttles (24 h)',
          width: 6,
          metrics: [m.lambdaMetric('Throttles', 'Sum').with({ period: Duration.days(1) })],
        }),
      ],
    ];
    const dashboard = new Dashboard(this, 'Dashboard', {
      dashboardName: `${prefix}overview`,
      defaultInterval: Duration.hours(3),
    });
    for (const row of widgets) {
      dashboard.addWidgets(...row);
    }
    return dashboard;
  }

  private addProdAlarms(
    props: ObservabilityStackProps,
    m: {
      custom: (name: string, statistic: string, dims?: Record<string, string>) => Metric;
      lambdaMetric: (name: string, statistic: string) => Metric;
      apiGatewayMetric: (name: string, statistic: string) => Metric;
      warmRequestDuration: (statistic: string) => Metric;
      acuFloor: Metric;
      dynamoOperations: (name: 'ThrottledRequests' | 'SystemErrors') => MathExpression;
    },
  ): void {
    const prefix = namePrefix(props.environment.name);
    const action = new SnsAction(this.alertTopic);
    const add = (alarm: Alarm): void => {
      alarm.addAlarmAction(action);
      alarm.addOkAction(action);
      this.alarms.push(alarm);
    };

    // 1. Lambda error rate above 1% over 5 minutes.
    add(
      new Alarm(this, 'ApiErrorRateAlarm', {
        alarmName: `${prefix}api-error-rate`,
        alarmDescription: `api Lambda error rate above ${ERROR_RATE_THRESHOLD_PERCENT}% over 5 minutes`,
        metric: new MathExpression({
          expression: '100 * errors / MAX([errors, invocations])',
          usingMetrics: {
            errors: m.lambdaMetric('Errors', 'Sum'),
            invocations: m.lambdaMetric('Invocations', 'Sum'),
          },
          period: FIVE_MINUTES,
          label: 'Error rate (%)',
        }),
        threshold: ERROR_RATE_THRESHOLD_PERCENT,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 2. API Gateway 5xx.
    add(
      new Alarm(this, 'ApiGateway5xxAlarm', {
        alarmName: `${prefix}apigateway-5xx`,
        alarmDescription: 'API Gateway returned 5xx responses',
        metric: m.apiGatewayMetric('5xx', 'Sum'),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 3. Warm p95 latency above 1 s. Requests that waited for Aurora to resume carry
    //    Resuming=true and are not part of this metric.
    add(
      new Alarm(this, 'WarmP95LatencyAlarm', {
        alarmName: `${prefix}warm-p95-latency`,
        alarmDescription: `Warm request p95 above ${WARM_P95_THRESHOLD_MS} ms (resume requests excluded)`,
        metric: m.warmRequestDuration('p95'),
        threshold: WARM_P95_THRESHOLD_MS,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 4. Any Lambda throttle: the reserved concurrency cap was hit.
    add(
      new Alarm(this, 'ApiThrottleAlarm', {
        alarmName: `${prefix}api-throttles`,
        alarmDescription: 'api Lambda was throttled: the concurrency cap was hit',
        metric: m.lambdaMetric('Throttles', 'Sum'),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 5. Import failures.
    add(
      new Alarm(this, 'ImportFailureAlarm', {
        alarmName: `${prefix}import-failures`,
        alarmDescription: 'An import job failed',
        metric: m.custom(CUSTOM_METRICS.importFailures, 'Sum'),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 6. Aurora at max ACU for 15 minutes.
    add(
      new Alarm(this, 'AuroraMaxAcuAlarm', {
        alarmName: `${prefix}aurora-max-acu`,
        alarmDescription: 'Aurora has been at its maximum ACU for 15 minutes',
        metric: m.acuFloor,
        threshold: props.environment.aurora.maxAcu,
        evaluationPeriods: 3,
        datapointsToAlarm: 3,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 7. DynamoDB: throttled requests and server errors on the log table. Both are reported per
    // operation, so the alarm sums the operations the app uses. The projection consumer's
    // IteratorAge (how far the audit trail trails the table) has its own alarm below.
    add(
      new Alarm(this, 'LogTableThrottleAlarm', {
        alarmName: `${prefix}log-throttled-requests`,
        alarmDescription: 'DynamoDB throttled requests on the log table',
        metric: m.dynamoOperations('ThrottledRequests'),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );
    add(
      new Alarm(this, 'LogTableSystemErrorsAlarm', {
        alarmName: `${prefix}log-system-errors`,
        alarmDescription: 'DynamoDB system errors (5xx) on the log table',
        metric: m.dynamoOperations('SystemErrors'),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );

    // 8. The history trails the table by about a second. Five minutes behind means the
    // projection consumer is failing or stuck, and the history endpoint shows stale rows.
    add(
      new Alarm(this, 'ProjectionIteratorAgeAlarm', {
        alarmName: `${prefix}projection-iterator-age`,
        alarmDescription: 'The audit projection is more than 5 minutes behind the log table',
        metric: new Metric({
          namespace: 'AWS/Lambda',
          metricName: 'IteratorAge',
          dimensionsMap: { FunctionName: `${prefix}projection` },
          statistic: 'Maximum',
          period: FIVE_MINUTES,
        }),
        threshold: 5 * 60 * 1000,
        evaluationPeriods: 1,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      }),
    );
  }

  /** The operations the log protocol uses; the DynamoDB metrics are per operation. */
  private dynamoOperations(
    tableName: string,
    name: 'ThrottledRequests' | 'SystemErrors',
  ): MathExpression {
    const operations = [
      'GetItem',
      'BatchGetItem',
      'Query',
      'PutItem',
      'UpdateItem',
      'TransactWriteItems',
    ];
    const usingMetrics: Record<string, Metric> = {};
    operations.forEach((operation, index) => {
      usingMetrics[`m${String(index)}`] = new Metric({
        namespace: 'AWS/DynamoDB',
        metricName: name,
        dimensionsMap: { TableName: tableName, Operation: operation },
        statistic: 'Sum',
        period: FIVE_MINUTES,
      });
    });
    return new MathExpression({
      expression: Object.keys(usingMetrics).join(' + '),
      usingMetrics,
      period: FIVE_MINUTES,
      label: name,
    });
  }

  /**
   * Monthly budget filtered by the `demandpro:environment` cost allocation tag. The tag must
   * be activated once in Billing (see infra/README.md), or the budget reports no spend.
   * Budgets need a subscriber, so without `alertEmail` no budget is created.
   */
  private addBudget(props: ObservabilityStackProps): void {
    const { environment, settings } = props;
    if (settings.alertEmail === undefined) {
      Annotations.of(this).addWarningV2(
        'demandpro:budget-skipped',
        'No alertEmail configured: the environment budget was not created.',
      );
      return;
    }
    new CfnBudget(this, 'EnvironmentBudget', {
      budget: {
        budgetName: `${namePrefix(environment.name)}monthly`,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: environment.budgetUsd, unit: 'USD' },
        costFilters: { TagKeyValue: [`user:${ENVIRONMENT_TAG}$${environment.name}`] },
      },
      notificationsWithSubscribers: budgetNotifications(settings.alertEmail),
    });
  }
}

/** Alerts when actual spend reaches 100% and when the forecast says it will. */
export function budgetNotifications(
  email: string,
): CfnBudget.NotificationWithSubscribersProperty[] {
  return (['ACTUAL', 'FORECASTED'] as const).map((notificationType) => ({
    notification: {
      notificationType,
      comparisonOperator: 'GREATER_THAN',
      threshold: 100,
      thresholdType: 'PERCENTAGE',
    },
    subscribers: [{ subscriptionType: 'EMAIL', address: email }],
  }));
}
