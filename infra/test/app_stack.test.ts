import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ENVIRONMENT_NAMES, environmentConfig } from '../lib/config';
import { synthesise, TEST_HOSTED_ZONE_ID, templateFor } from './test_app';

const { stacks } = synthesise();
const SIZES = {
  prod: { memory: 4096, concurrency: 10, rate: 50, burst: 100, retention: 30 },
  staging: { memory: 4096, concurrency: 5, rate: 20, burst: 40, retention: 14 },
  dev: { memory: 2048, concurrency: 3, rate: 20, burst: 40, retention: 7 },
} as const;

describe.each(ENVIRONMENT_NAMES)('%s AppStack', (env) => {
  const app = templateFor(stacks, env, 'app');
  const size = SIZES[env];

  it('defines the api, import and migrate Lambdas, with no stub handlers, auth or snapshot', () => {
    const names = Object.values(app.findResources('AWS::Lambda::Function'))
      .map((fn) => String(fn.Properties.FunctionName))
      .filter((name) => name.startsWith('demandpro-'))
      .sort();
    expect(names).toEqual([
      `demandpro-${env}-api`,
      `demandpro-${env}-import`,
      `demandpro-${env}-migrate`,
    ]);
    expect(JSON.stringify(app.toJSON())).not.toMatch(/-(auth|snapshot)"/);
  });

  it('starts the import Lambda from S3 ObjectCreated on imports/ and nothing else', () => {
    // The notification lives in this stack, on the re-imported imports bucket.
    const notifications = Object.values(app.findResources('Custom::S3BucketNotifications'));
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

  it('runs the import Lambda in the VPC for up to 15 minutes, one at a time, as app_user', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-import`,
      Timeout: 900,
      MemorySize: environmentConfig(env).import.memoryMb,
      ReservedConcurrentExecutions: 1,
      Handler: 'index.handler',
      Environment: {
        Variables: Match.objectLike({
          DB_USER: 'app_user',
          DB_NAME: 'demandpro',
          IMPORTS_BUCKET: Match.anyValue(),
        }),
      },
      VpcConfig: Match.objectLike({ SubnetIds: Match.anyValue() }),
    });
  });

  it('sizes the api Lambda from tech spec §15.5 and gives it a live alias', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-api`,
      MemorySize: size.memory,
      Timeout: 29,
      ReservedConcurrentExecutions: size.concurrency,
      Handler: 'index.handler',
      VpcConfig: Match.objectLike({
        SecurityGroupIds: Match.anyValue(),
        SubnetIds: Match.anyValue(),
      }),
    });
    app.hasResourceProperties('AWS::Lambda::Alias', { Name: 'live' });
    expect(Object.keys(app.findResources('AWS::Lambda::Version'))).toHaveLength(3);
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

  it('connects the api Lambda as app_user and passes the origin-verify secret', () => {
    app.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: `demandpro-${env}-api`,
      Environment: {
        Variables: Match.objectLike({
          DB_USER: 'app_user',
          DB_PORT: Match.anyValue(),
          ORIGIN_VERIFY_SECRET: Match.anyValue(),
        }),
      },
    });
  });

  it('retains log groups with the environment retention', () => {
    app.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: `/aws/lambda/demandpro-${env}-api`,
      RetentionInDays: size.retention,
    });
  });

  it('throttles the HTTP API and routes only /api/{proxy+}', () => {
    app.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: size.rate, ThrottlingBurstLimit: size.burst },
    });
    app.resourceCountIs('AWS::ApiGatewayV2::Route', 1);
    app.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: 'ANY /api/{proxy+}' });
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
