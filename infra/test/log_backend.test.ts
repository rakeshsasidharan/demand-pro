import { Stack } from 'aws-cdk-lib';
import { Match, type Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_NAMES,
  logTableName,
  parseRestoredTables,
  type EnvironmentName,
} from '../lib/config';
import { logAccessStatements, type LogRole } from '../lib/log_access';
import { iamStatements, synthesise, templateFor } from './test_app';

const { stacks } = synthesise({ alertEmail: 'alerts@example.com' });

type Statement = Record<string, unknown>;

function actionsOf(statement: Statement): string[] {
  return ([] as string[]).concat(statement['Action'] as string | string[]);
}

/** Statements of the execution roles of the app's functions, in the app stack. */
function functionStatements(template: Template): Statement[] {
  return Object.entries(template.findResources('AWS::IAM::Policy'))
    .filter(([id]) => /^(Api|Import|Snapshot|Migrate|Auth)Role/.test(id))
    .flatMap(
      ([, policy]) => (policy.Properties.PolicyDocument as { Statement: Statement[] }).Statement,
    );
}

describe.each(ENVIRONMENT_NAMES)('%s log table', (env) => {
  const data = templateFor(stacks, env, 'data');
  const prod = env === 'prod';

  it('is on demand with string pk and sk, TTL on ttl and a stream with new images', () => {
    data.resourceCountIs('AWS::DynamoDB::Table', 1);
    data.hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: `demandpro-${env}-log`,
      BillingMode: 'PAY_PER_REQUEST',
      KeySchema: [
        { AttributeName: 'pk', KeyType: 'HASH' },
        { AttributeName: 'sk', KeyType: 'RANGE' },
      ],
      AttributeDefinitions: Match.arrayWith([
        { AttributeName: 'pk', AttributeType: 'S' },
        { AttributeName: 'sk', AttributeType: 'S' },
      ]),
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      StreamSpecification: { StreamViewType: 'NEW_IMAGE' },
    });
  });

  it('has point-in-time recovery for 14 days', () => {
    data.hasResourceProperties('AWS::DynamoDB::Table', {
      PointInTimeRecoverySpecification: {
        PointInTimeRecoveryEnabled: true,
        RecoveryPeriodInDays: 14,
      },
    });
  });

  it(`${prod ? 'is' : 'is not'} protected against deletion`, () => {
    data.hasResourceProperties('AWS::DynamoDB::Table', { DeletionProtectionEnabled: prod });
    const table = Object.values(data.findResources('AWS::DynamoDB::Table'))[0];
    expect(table?.DeletionPolicy).toBe(prod ? 'Retain' : 'Delete');
  });

  it('has no secondary index', () => {
    const table = Object.values(data.findResources('AWS::DynamoDB::Table'))[0];
    expect(table?.Properties).not.toHaveProperty('GlobalSecondaryIndexes');
    expect(table?.Properties).not.toHaveProperty('LocalSecondaryIndexes');
  });
});

describe.each(ENVIRONMENT_NAMES)('%s data bucket', (env) => {
  const data = templateFor(stacks, env, 'data');
  const bucket = Object.entries(data.findResources('AWS::S3::Bucket')).find(([id]) =>
    id.startsWith('DataBucket'),
  )?.[1];

  it('is versioned, private and encrypted', () => {
    expect(bucket).toBeDefined();
    expect(bucket?.Properties.VersioningConfiguration).toEqual({ Status: 'Enabled' });
    expect(bucket?.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(JSON.stringify(bucket?.Properties.BucketEncryption)).toContain('AES256');
  });

  it('expires only noncurrent versions, after 7 days, and never current objects', () => {
    const rules = (bucket?.Properties.LifecycleConfiguration as { Rules: Statement[] }).Rules;
    const noncurrent = rules.find((rule) => rule['Id'] === 'expire-noncurrent-versions');
    expect(noncurrent?.['NoncurrentVersionExpiration']).toEqual({ NoncurrentDays: 7 });
    for (const rule of rules) {
      expect(rule).not.toHaveProperty('ExpirationInDays');
      expect(rule).not.toHaveProperty('ExpirationDate');
    }
  });

  it('refuses requests that do not use TLS', () => {
    const policies = JSON.stringify(data.findResources('AWS::S3::BucketPolicy'));
    expect(policies).toContain('"aws:SecureTransport":"false"');
    expect(policies).toContain('DataBucket');
  });

  it(`${env === 'prod' ? 'retains' : 'deletes'} the objects with the stack`, () => {
    expect(bucket?.DeletionPolicy).toBe(env === 'prod' ? 'Retain' : 'Delete');
  });
});

describe('the table name can be swapped for a restored table (design §7.3)', () => {
  const restored = synthesise({ restoredTables: { prod: 'demandpro-prod-log-restored' } });

  it('creates no table for that environment and points every role at the restored one', () => {
    const data = templateFor(restored.stacks, 'prod', 'data');
    data.resourceCountIs('AWS::DynamoDB::Table', 0);
    const app = JSON.stringify(templateFor(restored.stacks, 'prod', 'app').toJSON());
    expect(app).toContain('table/demandpro-prod-log-restored');
    expect(app).not.toContain('table/demandpro-prod-log"');
    const alarms = JSON.stringify(templateFor(restored.stacks, 'prod', 'observability').toJSON());
    expect(alarms).toContain('demandpro-prod-log-restored');
  });

  it('leaves the other environment alone', () => {
    templateFor(restored.stacks, 'dev', 'data').hasResourceProperties('AWS::DynamoDB::Table', {
      TableName: 'demandpro-dev-log',
    });
  });

  it('names the table by environment unless one is restored', () => {
    expect(logTableName('dev', {})).toBe('demandpro-dev-log');
    expect(logTableName('prod', { prod: 'demandpro-prod-log-2' })).toBe('demandpro-prod-log-2');
  });

  it.each([
    ['not an object', '[]', /keyed by environment/],
    ['bad JSON', '{', /valid JSON/],
    ['an unknown environment', { staging: 'demandpro-staging-log' }, /unknown environment/],
    [
      'another environment prefix',
      { prod: 'demandpro-dev-log' },
      /must start with "demandpro-prod-"/,
    ],
    ['an invalid name', { prod: 'demandpro-prod-log restored' }, /valid DynamoDB table name/],
    ['a non-string', { prod: 3 }, /valid DynamoDB table name/],
  ])('rejects %s', (_label, value, message) => {
    expect(() => parseRestoredTables(value)).toThrow(message);
  });

  it('accepts JSON text and the empty value', () => {
    expect(parseRestoredTables('{"dev":"demandpro-dev-log-b"}')).toEqual({
      dev: 'demandpro-dev-log-b',
    });
    expect(parseRestoredTables(undefined)).toEqual({});
    expect(parseRestoredTables('')).toEqual({});
  });
});

describe.each(ENVIRONMENT_NAMES)('%s IAM for the log table and data bucket', (env) => {
  const all = (e: EnvironmentName): Statement[] =>
    (['cert', 'network', 'data', 'app', 'observability'] as const).flatMap((kind) =>
      iamStatements(templateFor(stacks, e, kind)),
    );

  it('never grants dynamodb:Scan, a DynamoDB wildcard or S3 delete to any function role', () => {
    const statements = functionStatements(templateFor(stacks, env, 'app'));
    for (const statement of statements) {
      for (const action of actionsOf(statement)) {
        expect(action).not.toBe('dynamodb:Scan');
        expect(action).not.toMatch(/^dynamodb:\*$/);
        expect(action).not.toMatch(/^s3:(\*|Delete)/);
      }
    }
  });

  it('never grants dynamodb:Scan or a DynamoDB wildcard in any statement of the environment', () => {
    for (const statement of all(env)) {
      for (const action of actionsOf(statement)) {
        expect(action).not.toBe('dynamodb:Scan');
        expect(action).not.toBe('dynamodb:*');
      }
    }
  });

  it('puts a leading-keys condition on every DynamoDB statement of the function roles', () => {
    const dynamo = functionStatements(templateFor(stacks, env, 'app')).filter((statement) =>
      actionsOf(statement).some((action) => action.startsWith('dynamodb:')),
    );
    expect(dynamo.length).toBeGreaterThanOrEqual(5);
    for (const statement of dynamo) {
      expect(statement['Condition'], String(statement['Sid'])).toHaveProperty([
        'ForAllValues:StringLike',
        'dynamodb:LeadingKeys',
      ]);
      expect(statement['Resource']).not.toBe('*');
    }
  });

  it('names this environment table and bucket through its data stack, and no other', () => {
    const serialised = JSON.stringify(
      functionStatements(templateFor(stacks, env, 'app')).filter((statement) =>
        /dynamodb|s3:/.test(JSON.stringify(statement['Action'])),
      ),
    );
    expect(serialised).toContain(`DemandPro-${env}-Data:`);
    for (const other of ENVIRONMENT_NAMES.filter((name) => name !== env)) {
      expect(serialised).not.toContain(`DemandPro-${other}-`);
      expect(serialised).not.toContain(`demandpro-${other}-`);
    }
  });
});

describe('statements per role (design §18.3)', () => {
  const stack = new Stack();
  const resources = {
    tableArn: 'arn:aws:dynamodb:us-west-2:123456789012:table/demandpro-dev-log',
    streamArn: 'arn:aws:dynamodb:us-west-2:123456789012:table/demandpro-dev-log/stream/2026',
    bucketArn: 'arn:aws:s3:::demandpro-dev-data-123456789012',
  };
  const roles: LogRole[] = [
    'api',
    'import',
    'snapshot',
    'projectionConsumer',
    'garbageCollector',
    'drBundle',
  ];
  const rendered = (role: LogRole): Statement[] =>
    logAccessStatements(role, resources).map(
      (statement) => stack.resolve(statement.toStatementJson()) as Statement,
    );
  const keysOf = (statements: Statement[], suffix: string): string[] => {
    const found = statements.find((statement) => String(statement['Sid']).endsWith(suffix));
    return (
      (found?.['Condition'] as Record<string, Record<string, string[]>> | undefined)?.[
        'ForAllValues:StringLike'
      ]?.['dynamodb:LeadingKeys'] ?? []
    );
  };
  const prefixesOf = (statements: Statement[], action: string): string[] =>
    statements
      .filter((statement) => actionsOf(statement).includes(action))
      .flatMap((statement) => ([] as string[]).concat(statement['Resource'] as string | string[]))
      .map((arn) => arn.replace(`${resources.bucketArn}/`, ''));

  it.each(roles)(
    '%s: no scan, no wildcard actions, no resource outside this environment',
    (role) => {
      const statements = rendered(role);
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) {
        for (const action of actionsOf(statement)) {
          expect(action).not.toBe('dynamodb:Scan');
          expect(action).not.toMatch(/:\*$/);
        }
        for (const arn of ([] as string[]).concat(statement['Resource'] as string | string[])) {
          expect(arn).toMatch(/demandpro-dev-(log|data-123456789012)/);
        }
      }
    },
  );

  it('api reads six partitions and writes four, and cannot touch the audit trail', () => {
    const statements = rendered('api');
    expect(keysOf(statements, 'ReadLog')).toEqual([
      'SCN#*',
      'MODEL',
      'CONFIG',
      'JOB#*',
      'AUDIT#*',
      'MODELLOG',
    ]);
    expect(keysOf(statements, 'WriteLog')).toEqual(['SCN#*', 'MODEL', 'CONFIG', 'JOB#*']);
    expect(prefixesOf(statements, 's3:GetObject')).toEqual(['bases/*', 'deltas/*', 'models/*']);
    expect(prefixesOf(statements, 's3:PutObject')).toEqual(['deltas/*', 'models/*']);
  });

  it('import and snapshot reach fewer partitions than the api', () => {
    expect(keysOf(rendered('import'), 'ReadLog')).toEqual(['SCN#*', 'MODEL', 'JOB#*']);
    expect(keysOf(rendered('import'), 'WriteLog')).toEqual(['SCN#*', 'MODEL', 'JOB#*']);
    expect(prefixesOf(rendered('import'), 's3:PutObject')).toEqual([
      'bases/*',
      'deltas/*',
      'models/*',
    ]);
    expect(keysOf(rendered('snapshot'), 'ReadLog')).toEqual(['SCN#*', 'MODEL']);
    expect(keysOf(rendered('snapshot'), 'WriteLog')).toEqual(['SCN#*']);
    expect(prefixesOf(rendered('snapshot'), 's3:PutObject')).toEqual(['bases/*']);
  });

  it('only the projection consumer writes the audit trail, and it reads the stream, not the table', () => {
    for (const role of roles) {
      const writes = keysOf(rendered(role), 'WriteLog');
      expect(writes.includes('AUDIT#*'), role).toBe(role === 'projectionConsumer');
      expect(writes.includes('MODELLOG'), role).toBe(role === 'projectionConsumer');
    }
    const consumer = rendered('projectionConsumer');
    expect(keysOf(consumer, 'ReadLog')).toEqual([]);
    const stream = consumer.find(
      (statement) => statement['Sid'] === 'projectionConsumerReadStream',
    );
    expect(stream?.['Resource']).toBe(resources.streamArn);
    expect(prefixesOf(consumer, 's3:GetObject')).toEqual(['deltas/*']);
  });

  it('only the garbage collector may delete, and only on the three blob prefixes', () => {
    for (const role of roles) {
      const deletes = prefixesOf(rendered(role), 's3:DeleteObject');
      expect(deletes, role).toEqual(
        role === 'garbageCollector' ? ['bases/*', 'deltas/*', 'models/*'] : [],
      );
    }
    const gc = rendered('garbageCollector');
    expect(
      gc.some((statement) => actionsOf(statement).some((a) => /dynamodb:(Put|Update)/.test(a))),
    ).toBe(false);
  });

  it('the DR bundle job exports the table and reads blobs and the tails, and writes no item', () => {
    const statements = rendered('drBundle');
    const actions = statements.flatMap(actionsOf);
    expect(actions).toContain('dynamodb:ExportTableToPointInTime');
    expect(keysOf(statements, 'ReadLog')).toEqual(['SCN#*', 'MODEL']);
    expect(keysOf(statements, 'WriteLog')).toEqual([]);
    expect(
      actions.filter((action) => /dynamodb:(Put|Update|Delete|BatchWrite)/.test(action)),
    ).toEqual([]);
  });
});

describe('alarms on the log table (prod)', () => {
  const observability = templateFor(stacks, 'prod', 'observability');

  it('alarms on throttled requests and system errors of the log table', () => {
    for (const [name, metric] of [
      ['log-throttled-requests', 'ThrottledRequests'],
      ['log-system-errors', 'SystemErrors'],
    ] as const) {
      observability.hasResourceProperties('AWS::CloudWatch::Alarm', {
        AlarmName: `demandpro-prod-${name}`,
        Threshold: 1,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
        TreatMissingData: 'notBreaching',
        Metrics: Match.arrayWith([
          Match.objectLike({
            MetricStat: Match.objectLike({
              Metric: Match.objectLike({
                Namespace: 'AWS/DynamoDB',
                MetricName: metric,
                Dimensions: Match.arrayWith([{ Name: 'TableName', Value: 'demandpro-prod-log' }]),
              }),
            }),
          }),
        ]),
      });
    }
  });

  it('has no alarm in dev', () => {
    templateFor(stacks, 'dev', 'observability').resourceCountIs('AWS::CloudWatch::Alarm', 0);
  });
});
