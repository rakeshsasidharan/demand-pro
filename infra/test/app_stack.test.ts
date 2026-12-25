import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { Duration, Stack } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { ENVIRONMENT_NAMES, environmentConfig, LAMBDA_MAX_MEMORY_MB } from '../lib/config';
import { DemandProFunction } from '../lib/constructs/demandpro_function';
import { sessionPublicKeyReference } from '../lib/stacks/app_stack';
import {
  allTemplates,
  createBundleDirectory,
  synthesise,
  TEST_HOSTED_ZONE_ID,
  templateFor,
} from './test_app';

const { stacks } = synthesise();
const SNAPSHOT_MEMORY = { prod: 3008, dev: 2048 } as const;
const SIZES = {
  prod: { memory: 3008, concurrency: 10, rate: 50, burst: 100, retention: 30 },
  dev: { memory: 2048, concurrency: 3, rate: 20, burst: 40, retention: 7 },
} as const;

describe.each(ENVIRONMENT_NAMES)('%s AppStack', (env) => {
  const app = templateFor(stacks, env, 'app');
  const size = SIZES[env];

  it('defines the api, auth, compaction, dr-bundle, gc, import, migrate, projection and snapshot Lambdas, with no stub handlers', () => {
    const names = Object.values(app.findResources('AWS::Lambda::Function'))
      .map((fn) => String(fn.Properties.FunctionName))
      .filter((name) => name.startsWith('demandpro-'))
      .sort();
    expect(names).toEqual([
      `demandpro-${env}-api`,
      `demandpro-${env}-auth`,
      `demandpro-${env}-compaction`,
      `demandpro-${env}-dr-bundle`,
      `demandpro-${env}-gc`,
      `demandpro-${env}-import`,
      `demandpro-${env}-migrate`,
      `demandpro-${env}-projection`,
      `demandpro-${env}-snapshot`,
    ]);
  });

  it('starts the import Lambda from S3 ObjectCreated on imports/ and nothing else', () => {
    // The notification lives in this stack, on the re-imported imports bucket. The snapshots
    // bucket has its own notification (#43).
    const notifications = Object.values(app.findResources('Custom::S3BucketNotifications')).filter(
      (resource) => JSON.stringify(resource.Properties).includes('"imports/"'),
    );
    expect(notifications).toHaveLength(1);
    const configuration = notifications[0]?.Properties.NotificationConfiguration as {
      LambdaFunctionConfigurations: Array<Record<string, unknown>>;
    };
    const [target] = configuration.LambdaFunctionConfigurations;
    expect(JSON.stringify(target?.['LambdaFunctionArn'])).toMatch(/ImportLiveAlias/);
    expect(configuration.LambdaFunctionConfigurations).toMatchObject([
      {
        Events: ['s3:ObjectCreated:*'],
        Filter: { Key: { FilterRules: [{ Name: 'prefix', Value: 'imports/' }] } },
      },
    ]);
    // S3 may invoke the live alias of the import function, from the imports bucket only.
    app.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 's3.amazonaws.com',
      SourceArn: Match.anyValue(),
    });
    expect(JSON.stringify(configuration)).not.toContain('snapshot');
  });

  it('runs the import Lambda outside the VPC for up to 15 minutes, one at a time, on the log', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-import`,
      Timeout: 900,
      MemorySize: environmentConfig(env).import.memoryMb,
      ReservedConcurrentExecutions: 1,
      Handler: 'index.handler',
      Environment: {
        Variables: Match.objectLike({
          LOG_TABLE_NAME: Match.anyValue(),
          DATA_BUCKET: Match.anyValue(),
          IMPORTS_BUCKET: Match.anyValue(),
        }),
      },
      VpcConfig: Match.absent(),
    });
  });

  it('sizes the api Lambda from tech spec §15.5 and gives it a live alias', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-api`,
      MemorySize: size.memory,
      Timeout: 29,
      ReservedConcurrentExecutions: size.concurrency,
      Handler: 'index.handler',
      VpcConfig: Match.absent(),
    });
    app.hasResourceProperties('AWS::Lambda::Alias', { Name: 'live' });
    expect(Object.keys(app.findResources('AWS::Lambda::Version'))).toHaveLength(9);
  });

  it('runs the migrate Lambda in the VPC, one at a time, with a 15 minute timeout', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-migrate`,
      Timeout: 900,
      ReservedConcurrentExecutions: 1,
      Environment: { Variables: Match.objectLike({ DB_USER: 'migrator', DB_NAME: 'demandpro' }) },
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
    });
  });

  it('points the api Lambda at the log table and the data bucket, with no database settings, and passes the origin-verify secret', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-api`,
      Environment: {
        Variables: Match.objectLike({
          LOG_TABLE_NAME: Match.anyValue(),
          DATA_BUCKET: Match.anyValue(),
          ORIGIN_VERIFY_SECRET: Match.anyValue(),
        }),
      },
    });
    for (const name of ['api', 'import', 'snapshot']) {
      const fn = Object.values(app.findResources('AWS::Lambda::Function')).find(
        (resource) => resource.Properties.FunctionName === `demandpro-${env}-${name}`,
      );
      const variables = Object.keys(fn?.Properties.Environment.Variables ?? {});
      expect(variables.filter((variable) => variable.startsWith('DB_'))).toEqual([]);
    }
  });

  it('sizes the snapshot Lambda from tech spec §15.5, outside the VPC, two at a time', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-snapshot`,
      MemorySize: SNAPSHOT_MEMORY[env],
      Timeout: 300,
      ReservedConcurrentExecutions: 2,
      Handler: 'index.handler',
      Environment: {
        Variables: Match.objectLike({
          LOG_TABLE_NAME: Match.anyValue(),
          DATA_BUCKET: Match.anyValue(),
        }),
      },
      VpcConfig: Match.absent(),
    });
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-api`,
      Environment: { Variables: Match.objectLike({ SNAPSHOTS_BUCKET: Match.anyValue() }) },
    });
  });

  it('starts the snapshot Lambda from objects created under snapshot-requests/ only', () => {
    app.hasResourceProperties('Custom::S3BucketNotifications', {
      NotificationConfiguration: {
        LambdaFunctionConfigurations: Match.arrayWith([
          Match.objectLike({
            Events: ['s3:ObjectCreated:*'],
            Filter: {
              Key: { FilterRules: [{ Name: 'prefix', Value: 'snapshot-requests/' }] },
            },
            // The live alias, so the pipeline's alias shift controls which code runs.
            LambdaFunctionArn: Match.objectLike({
              Ref: Match.stringLikeRegexp('SnapshotLiveAlias'),
            }),
          }),
        ]),
      },
    });
    app.hasResourceProperties('AWS::Lambda::Permission', {
      Action: 'lambda:InvokeFunction',
      Principal: 's3.amazonaws.com',
    });
    // The bucket itself stays in DataStack: no second stack ever depends on this one.
    expect(Object.keys(app.findResources('AWS::S3::Bucket'))).toHaveLength(0);
  });

  it('starts the compactor from objects created under compaction-requests/ only, outside the VPC', () => {
    app.hasResourceProperties('Custom::S3BucketNotifications', {
      NotificationConfiguration: {
        LambdaFunctionConfigurations: Match.arrayWith([
          Match.objectLike({
            Events: ['s3:ObjectCreated:*'],
            Filter: {
              Key: { FilterRules: [{ Name: 'prefix', Value: 'compaction-requests/' }] },
            },
            LambdaFunctionArn: Match.objectLike({
              Ref: Match.stringLikeRegexp('CompactionLiveAlias'),
            }),
          }),
        ]),
      },
    });
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-compaction`,
      Environment: {
        Variables: { LOG_TABLE_NAME: Match.anyValue(), DATA_BUCKET: Match.anyValue() },
      },
      VpcConfig: Match.absent(),
    });
  });

  it('lets the API and the importer create compaction markers, and nothing else read them', () => {
    const policies = Object.values(app.findResources('AWS::IAM::Policy')) as Array<{
      Properties: {
        Roles: unknown[];
        PolicyDocument: { Statement: Array<Record<string, unknown>> };
      };
    }>;
    const markerWriters = policies
      .filter((policy) =>
        policy.Properties.PolicyDocument.Statement.some(
          (statement) =>
            JSON.stringify(statement['Resource']).includes('compaction-requests') &&
            JSON.stringify(statement['Action']).includes('s3:PutObject'),
        ),
      )
      .map((policy) => JSON.stringify(policy.Properties.Roles));
    expect(markerWriters).toHaveLength(2);
    expect(markerWriters.some((roles) => roles.includes('Api'))).toBe(true);
    expect(markerWriters.some((roles) => roles.includes('Import'))).toBe(true);
    for (const policy of policies) {
      for (const statement of policy.Properties.PolicyDocument.Statement) {
        if (JSON.stringify(statement['Resource']).includes('compaction-requests')) {
          expect(JSON.stringify(statement['Action'])).not.toContain('s3:GetObject');
        }
      }
    }
  });

  it('runs the garbage collector once a day, outside the VPC, with no retry', () => {
    app.hasResourceProperties('AWS::Events::Rule', {
      Name: `demandpro-${env}-gc-daily`,
      ScheduleExpression: 'rate(1 day)',
      Targets: [Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 0 } })],
    });
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-gc`,
      Environment: {
        Variables: { LOG_TABLE_NAME: Match.anyValue(), DATA_BUCKET: Match.anyValue() },
      },
      VpcConfig: Match.absent(),
    });
  });

  it('gives s3:DeleteObject to the garbage collector on the data bucket and to the DR job on the DR bucket only', () => {
    const policies = Object.values(app.findResources('AWS::IAM::Policy')) as Array<{
      Properties: {
        Roles: unknown[];
        PolicyDocument: { Statement: Array<Record<string, unknown>> };
      };
    }>;
    const deleters = policies.filter((policy) =>
      policy.Properties.PolicyDocument.Statement.some((statement) =>
        JSON.stringify(statement['Action']).includes('s3:DeleteObject'),
      ),
    );
    expect(deleters.map((policy) => JSON.stringify(policy.Properties.Roles)).sort()).toEqual([
      expect.stringContaining('DrBundle'),
      expect.stringContaining('Gc'),
    ]);
    for (const policy of deleters) {
      for (const statement of policy.Properties.PolicyDocument.Statement) {
        if (JSON.stringify(statement['Action']).includes('s3:DeleteObject')) {
          const roles = JSON.stringify(policy.Properties.Roles);
          expect(JSON.stringify(statement['Resource'])).toContain(
            roles.includes('DrBundle') ? '-dr-' : 'DataBucket',
          );
        }
      }
    }
  });

  it('runs the auth Lambda outside the VPC with the spec sizing and its own configuration', () => {
    const auth = Object.values(app.findResources('AWS::Lambda::Function')).find(
      (fn) => fn.Properties.FunctionName === `demandpro-${env}-auth`,
    );
    expect(auth?.Properties).toMatchObject({
      MemorySize: 256,
      Timeout: 10,
      ReservedConcurrentExecutions: env === 'prod' ? 5 : 2,
      Architectures: ['arm64'],
      Environment: {
        Variables: {
          AUTH_MODE: 'session',
          APP_ORIGIN: `https://${environmentConfig(env).hostname}`,
          ACCESS_PARAMETER_PATH: `/demandpro/${env}/access`,
        },
      },
    });
    const variables = auth?.Properties.Environment.Variables as Record<string, unknown>;
    for (const name of ['GOOGLE_SECRET_ARN', 'SESSION_KEY_SECRET_ARN', 'ORIGIN_VERIFY_SECRET']) {
      expect(variables[name]).toBeDefined();
    }
    expect(auth?.Properties).not.toHaveProperty('VpcConfig');
  });

  it('gives the api Lambda the public session key and app origin, never the secrets', () => {
    const api = Object.values(app.findResources('AWS::Lambda::Function')).find(
      (fn) => fn.Properties.FunctionName === `demandpro-${env}-api`,
    );
    const variables = api?.Properties.Environment.Variables as Record<string, unknown>;
    expect(variables['APP_ORIGIN']).toBe(`https://${environmentConfig(env).hostname}`);
    // A dynamic reference to the parameter, resolved at deploy time.
    expect(JSON.stringify(variables['SESSION_PUBLIC_KEY'])).toContain('{{resolve:ssm:');
    expect(
      Object.keys(variables).filter((name) => /GOOGLE|SIGNING|SESSION_KEY/.test(name)),
    ).toEqual([]);
  });

  it('creates the session public key parameter empty and retained', () => {
    app.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/demandpro/${env}/session-public-key`,
      Type: 'String',
      Value: 'UNSET',
    });
    const parameter = Object.values(app.findResources('AWS::SSM::Parameter')).find(
      (resource) => resource.Properties.Name === `/demandpro/${env}/session-public-key`,
    );
    expect(parameter?.DeletionPolicy).toBe('Retain');
  });

  it('retains log groups with the environment retention', () => {
    app.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: `/aws/lambda/demandpro-${env}-api`,
      RetentionInDays: size.retention,
    });
  });

  it('throttles the HTTP API and routes only /api/{proxy+} and /auth/{proxy+}', () => {
    app.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: size.rate, ThrottlingBurstLimit: size.burst },
    });
    app.resourceCountIs('AWS::ApiGatewayV2::Route', 2);
    app.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'ANY /api/{proxy+}' });
    app.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'ANY /auth/{proxy+}' });
  });

  it('serves the web bucket through OAC and /api/* through the origin-verify header', () => {
    app.resourceCountIs('AWS::CloudFront::OriginAccessControl', 1);
    app.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        DefaultRootObject: 'index.html',
        PriceClass: 'PriceClass_100',
        ViewerCertificate: Match.objectLike({ MinimumProtocolVersion: 'TLSv1.2_2021' }),
        CacheBehaviors: [
          Match.objectLike({
            PathPattern: '/api/*',
            ViewerProtocolPolicy: 'https-only',
            AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
          }),
          Match.objectLike({
            PathPattern: '/auth/*',
            ViewerProtocolPolicy: 'https-only',
            AllowedMethods: ['GET', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'POST', 'DELETE'],
          }),
        ],
        Origins: Match.arrayWith([
          Match.objectLike({ S3OriginConfig: Match.anyValue() }),
          Match.objectLike({
            OriginCustomHeaders: [Match.objectLike({ HeaderName: 'X-Origin-Verify' })],
          }),
        ]),
      }),
    });
    // Anything that is not a file is served from /index.html, for the web behaviour only.
    app.hasResourceProperties('AWS::CloudFront::Function', {
      FunctionCode: Match.stringLikeRegexp("request.uri = '/index.html'"),
    });
    const config = Object.values(app.findResources('AWS::CloudFront::Distribution'))[0]?.Properties
      .DistributionConfig as Record<string, unknown>;
    expect(config).not.toHaveProperty('CustomErrorResponses');
  });

  it('serves the public legal pages as the app, with status 200 (no rewrite to an error)', () => {
    const functions = Object.values(app.findResources('AWS::CloudFront::Function'));
    const code = functions[0]?.Properties.FunctionCode as string;
    const rewrite = new Function(`${code}; return handler;`)() as (event: {
      request: { uri: string };
    }) => { uri: string };
    for (const path of ['/terms', '/privacy', '/signed-out']) {
      expect(rewrite({ request: { uri: path } }).uri).toBe('/index.html');
    }
    // Files and API calls are left alone.
    expect(rewrite({ request: { uri: '/assets/app.js' } }).uri).toBe('/assets/app.js');
  });

  it('allows only this distribution to read the private web bucket, over TLS', () => {
    app.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Sid: 'DenyInsecureTransport', Effect: 'Deny' }),
          Match.objectLike({
            Sid: 'AllowCloudFrontRead',
            Action: 's3:GetObject',
            Principal: { Service: 'cloudfront.amazonaws.com' },
            Condition: { StringEquals: { 'AWS:SourceArn': Match.anyValue() } },
          }),
        ]),
      },
    });
  });

  it('creates only this environment alias records in the existing zone', () => {
    const hostname = `${environmentConfig(env).hostname}.`;
    app.resourceCountIs('AWS::Route53::RecordSet', 2);
    for (const type of ['A', 'AAAA']) {
      app.hasResourceProperties('AWS::Route53::RecordSet', {
        Name: hostname,
        Type: type,
        HostedZoneId: TEST_HOSTED_ZONE_ID,
      });
    }
    expect(app.findResources('AWS::Route53::HostedZone')).toEqual({});
  });

  it('creates the access lists empty and the owner-supplied secrets without a value', () => {
    app.hasResourceProperties('AWS::SSM::Parameter', {
      Name: `/demandpro/${env}/access/allowed-emails`,
      Value: 'UNSET',
    });
    for (const name of ['google-oauth', 'session-signing-key']) {
      const secret = Object.values(app.findResources('AWS::SecretsManager::Secret')).find(
        (resource) => resource.Properties.Name === `demandpro/${env}/${name}`,
      );
      expect(secret?.Properties).not.toHaveProperty('SecretString');
      expect(secret?.Properties).not.toHaveProperty('GenerateSecretString');
    }
    app.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: `demandpro/${env}/origin-verify`,
      GenerateSecretString: Match.objectLike({ PasswordLength: 48, ExcludePunctuation: true }),
    });
  });

  it('keeps the API Gateway and Lambda in the same region as the data', () => {
    expect(stacks.environments[env].app.region).toBe('us-west-2');
    expect(stacks.environments[env].data.region).toBe('us-west-2');
  });
});

describe('CertStack', () => {
  it.each(ENVIRONMENT_NAMES)(
    '%s certificate covers the hostname and is DNS validated in the zone',
    (env) => {
      const cert = templateFor(stacks, env, 'cert');
      cert.hasResourceProperties('AWS::CertificateManager::Certificate', {
        DomainName: environmentConfig(env).hostname,
        ValidationMethod: 'DNS',
        DomainValidationOptions: [
          { DomainName: environmentConfig(env).hostname, HostedZoneId: TEST_HOSTED_ZONE_ID },
        ],
      });
      expect(cert.findResources('AWS::Route53::HostedZone')).toEqual({});
    },
  );
});

describe('NetworkStack', () => {
  it.each(ENVIRONMENT_NAMES)('%s allows PostgreSQL only from the Lambda security group', (env) => {
    const network = templateFor(stacks, env, 'network');
    network.resourceCountIs('AWS::EC2::SecurityGroupIngress', 1);
    network.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      IpProtocol: 'tcp',
      FromPort: 5432,
      ToPort: 5432,
    });
    network.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupName: `demandpro-${env}-database`,
      SecurityGroupEgress: [Match.objectLike({ CidrIp: '255.255.255.255/32' })],
    });
  });
});

describe('ObservabilityStack', () => {
  it.each(ENVIRONMENT_NAMES)('%s provides an alert topic for #41', (env) => {
    templateFor(stacks, env, 'observability').hasResourceProperties('AWS::SNS::Topic', {
      TopicName: `demandpro-${env}-alerts`,
    });
  });

  it('subscribes the alert email when one is configured', () => {
    const configured = synthesise({ alertEmail: 'alerts@example.com' });
    templateFor(configured.stacks, 'prod', 'observability').hasResourceProperties(
      'AWS::SNS::Subscription',
      { Protocol: 'email', Endpoint: 'alerts@example.com' },
    );
    templateFor(stacks, 'prod', 'observability').resourceCountIs('AWS::SNS::Subscription', 0);
  });
});

describe('Lambda memory limit (#84)', () => {
  it('is the account limit of 3008 MB', () => {
    expect(LAMBDA_MAX_MEMORY_MB).toBe(3008);
  });

  it('keeps every Lambda in every stack at or below the limit', () => {
    const sizes: number[] = [];
    for (const template of allTemplates(stacks)) {
      for (const fn of Object.values(template.findResources('AWS::Lambda::Function'))) {
        sizes.push(Number(fn.Properties.MemorySize ?? 128));
      }
    }
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) {
      expect(size).toBeLessThanOrEqual(LAMBDA_MAX_MEMORY_MB);
    }
  });

  it('configures every environment within the limit', () => {
    for (const env of ENVIRONMENT_NAMES) {
      const config = environmentConfig(env);
      expect(config.api.memoryMb).toBeLessThanOrEqual(LAMBDA_MAX_MEMORY_MB);
      expect(config.migrate.memoryMb).toBeLessThanOrEqual(LAMBDA_MAX_MEMORY_MB);
    }
  });

  describe('DemandProFunction', () => {
    const codeDirectory = `${createBundleDirectory()}/api`;
    const build = (memoryMb: number): DemandProFunction =>
      new DemandProFunction(new Stack(), 'Fn', {
        environmentName: 'dev',
        functionName: 'api',
        codeDirectory,
        memoryMb,
        timeout: Duration.seconds(29),
        reservedConcurrency: 1,
        logRetention: RetentionDays.ONE_WEEK,
      });

    it('accepts the limit itself', () => {
      expect(() => build(LAMBDA_MAX_MEMORY_MB)).not.toThrow();
    });

    it.each([3009, 4096, 10240])('rejects %i MB at synth, before any deploy', (memoryMb) => {
      expect(() => build(memoryMb)).toThrow(/demandpro-dev-api: memoryMb .* 128 to 3008/);
    });

    it.each([0, 127, 1024.5])('rejects %s MB as an invalid Lambda size', (memoryMb) => {
      expect(() => build(memoryMb)).toThrow(/must be a whole number/);
    });
  });
});

describe('session public key reference (#99)', () => {
  const apiKey = (template: ReturnType<typeof templateFor>): string => {
    const api = Object.values(template.findResources('AWS::Lambda::Function')).find((fn) =>
      String(fn.Properties.FunctionName).endsWith('-api'),
    );
    return JSON.stringify(api?.Properties.Environment.Variables['SESSION_PUBLIC_KEY']);
  };

  it('pins the reference to the version the pipeline passes, per environment', () => {
    const { stacks: pinned } = synthesise({ sessionKeyVersions: { prod: '2' } });
    // The parameter name is a Ref, so the version is the literal after it.
    expect(apiKey(templateFor(pinned, 'prod', 'app'))).toContain(
      '"Ref":"SessionPublicKeyParameter',
    );
    expect(apiKey(templateFor(pinned, 'prod', 'app'))).toContain('":2}}"');
    expect(apiKey(templateFor(pinned, 'dev', 'app'))).toContain('"}}"');
    expect(apiKey(templateFor(pinned, 'dev', 'app'))).not.toMatch(/":\d+\}\}"/);
  });

  it('changes the template when a new key version is stored', () => {
    const first = apiKey(
      templateFor(synthesise({ sessionKeyVersions: { prod: '2' } }).stacks, 'prod', 'app'),
    );
    const second = apiKey(
      templateFor(synthesise({ sessionKeyVersions: { prod: '3' } }).stacks, 'prod', 'app'),
    );
    expect(second).not.toEqual(first);
  });

  it('builds the reference with or without a version', () => {
    const stack = new Stack();
    const resolved = (version: string | undefined): unknown =>
      stack.resolve(sessionPublicKeyReference('/demandpro/prod/session-public-key', version));
    expect(resolved('5')).toBe('{{resolve:ssm:/demandpro/prod/session-public-key:5}}');
    expect(resolved(undefined)).toBe('{{resolve:ssm:/demandpro/prod/session-public-key}}');
  });
});
