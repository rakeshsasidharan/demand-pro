import { Annotations, CfnOutput, Fn, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { HttpApi, HttpMethod, HttpStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import type { ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  Function as CloudFrontFunction,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HttpVersion,
  OriginRequestPolicy,
  PriceClass,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { HttpOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import type { IVpc, ISecurityGroup } from 'aws-cdk-lib/aws-ec2';
import { AnyPrincipal, Effect, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import type { IDatabaseCluster } from 'aws-cdk-lib/aws-rds';
import { AaaaRecord, ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { Bucket, BucketPolicy, EventType, type IBucket } from 'aws-cdk-lib/aws-s3';
import { LambdaDestination } from 'aws-cdk-lib/aws-s3-notifications';
import { CfnSecret, Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { StringListParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { join } from 'node:path';
import { parameterPath, secretName, type EnvironmentConfig, type InfraSettings } from '../config';
import { DemandProFunction } from '../constructs/demandpro_function';
import { DATABASE_NAME } from './data_stack';

/** Database users the Lambdas connect as through IAM authentication (tech spec §15.8). */
export const API_DB_USER = 'app_user';
export const MIGRATE_DB_USER = 'migrator';

/** Placeholder stored in the access allowlists until the owner edits them (fails closed). */
export const ALLOWLIST_PLACEHOLDER = 'UNSET';

/** Header CloudFront adds so API Gateway traffic that bypasses CloudFront is rejected. */
export const ORIGIN_VERIFY_HEADER = 'X-Origin-Verify';

export interface AppStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly settings: InfraSettings;
  readonly vpc: IVpc;
  readonly lambdaSecurityGroup: ISecurityGroup;
  readonly cluster: IDatabaseCluster;
  readonly webBucket: IBucket;
  readonly importsBucket: IBucket;
  readonly snapshotsBucket: IBucket;
  readonly certificate: ICertificate;
  readonly webAclArn: string | undefined;
}

/**
 * Serves unknown extensionless paths from `/index.html` so client-side routes work. It is
 * attached to the web behaviour only: a distribution-wide error response would also rewrite
 * 403 and 404 answers from `/api/*`.
 */
const SPA_REWRITE_FUNCTION = `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.indexOf('.') === -1) {
    request.uri = '/index.html';
  }
  return request;
}`;

export class AppStack extends Stack {
  public readonly distribution: Distribution;
  public readonly httpApi: HttpApi;
  public readonly apiFunction: DemandProFunction;
  public readonly migrateFunction: DemandProFunction;
  public readonly snapshotFunction: DemandProFunction;
  public readonly originVerifySecret: Secret;

  public constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const { environment, settings } = props;
    const envName = environment.name;
    const retain = environment.protected;
    const dbConnectArn = (user: string): string =>
      `arn:${this.partition}:rds-db:${this.region}:${this.account}:dbuser:${props.cluster.clusterResourceIdentifier}/${user}`;

    // --- Secrets and access parameters ------------------------------------------------
    // Only the auth Lambda (#39) is granted access to anything under /access and to the
    // Google and signing-key secrets. Values the owner supplies are created empty and
    // retained, so deploys never overwrite them.
    this.originVerifySecret = new Secret(this, 'OriginVerifySecret', {
      secretName: secretName(envName, 'origin-verify'),
      description: `Shared secret CloudFront sends to API Gateway for ${envName}`,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: retain ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    });
    for (const [logicalId, name, description] of [
      ['GoogleOAuthSecret', 'google-oauth', 'Google OAuth client ID and secret (set by the owner)'],
      [
        'SessionSigningKeySecret',
        'session-signing-key',
        'ES256 session signing key (set by the owner)',
      ],
    ] as const) {
      const secret = new CfnSecret(this, logicalId, {
        name: secretName(envName, name),
        description,
      });
      secret.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    for (const [logicalId, name, description] of [
      ['AllowedEmailsParameter', 'allowed-emails', 'Planners who can view and edit values'],
      ['AdminEmailsParameter', 'admin-emails', 'Admins who can also change the model'],
    ] as const) {
      const parameter = new StringListParameter(this, logicalId, {
        parameterName: parameterPath(envName, `access/${name}`),
        description,
        stringListValue: [ALLOWLIST_PLACEHOLDER],
      });
      parameter.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }

    // --- Lambdas ------------------------------------------------------------------------
    const databaseEnvironment = {
      DB_HOST: props.cluster.clusterEndpoint.hostname,
      DB_PORT: props.cluster.clusterEndpoint.port.toString(),
      DB_NAME: DATABASE_NAME,
    };
    const vpcPlacement = { vpc: props.vpc, securityGroup: props.lambdaSecurityGroup };
    // Without s3:ListBucket, S3 answers 403 instead of 404 for a missing key, so a cold start
    // could not tell "no snapshot yet" from "access denied". Limited to the snapshots prefix.
    const listSnapshots = new PolicyStatement({
      sid: 'ListSnapshots',
      actions: ['s3:ListBucket'],
      resources: [props.snapshotsBucket.bucketArn],
      conditions: { StringLike: { 's3:prefix': ['snapshots/*'] } },
    });

    this.apiFunction = new DemandProFunction(this, 'Api', {
      environmentName: envName,
      functionName: 'api',
      pinnedLiveVersion: settings.liveVersions['api'],
      codeDirectory: join(settings.lambdaBundleDir, 'api'),
      memoryMb: environment.api.memoryMb,
      timeout: environment.api.timeout,
      reservedConcurrency: environment.api.reservedConcurrency,
      logRetention: environment.logRetention,
      retainLogs: retain,
      vpc: vpcPlacement,
      environment: {
        ...databaseEnvironment,
        DB_USER: API_DB_USER,
        IMPORTS_BUCKET: props.importsBucket.bucketName,
        SNAPSHOTS_BUCKET: props.snapshotsBucket.bucketName,
        // CloudFront and the Lambdas share this value. In-VPC functions cannot call Secrets
        // Manager (there is no endpoint), so it is resolved at deploy time.
        ORIGIN_VERIFY_SECRET: this.originVerifySecret.secretValue.unsafeUnwrap(),
      },
      policyStatements: [
        new PolicyStatement({
          sid: 'DatabaseConnect',
          actions: ['rds-db:connect'],
          resources: [dbConnectArn(API_DB_USER)],
        }),
        // imports/*: read and write (presigned upload targets and the import status files).
        new PolicyStatement({
          sid: 'ImportObjects',
          actions: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload'],
          resources: [props.importsBucket.arnForObjects('imports/*')],
        }),
        new PolicyStatement({
          sid: 'ReadSnapshots',
          actions: ['s3:GetObject'],
          resources: [props.snapshotsBucket.arnForObjects('snapshots/*')],
        }),
        listSnapshots,
        new PolicyStatement({
          sid: 'RequestSnapshots',
          actions: ['s3:PutObject'],
          resources: [props.snapshotsBucket.arnForObjects('snapshot-requests/*')],
        }),
      ],
    });

    // Started by S3 events on `snapshot-requests/` (below). Reads the cube from Postgres as
    // app_user and writes snapshots (tech spec §15.2, §15.8). Two at a time at most, which also
    // bounds the Aurora connections it adds.
    this.snapshotFunction = new DemandProFunction(this, 'Snapshot', {
      environmentName: envName,
      functionName: 'snapshot',
      codeDirectory: join(settings.lambdaBundleDir, 'snapshot'),
      memoryMb: environment.snapshot.memoryMb,
      timeout: environment.snapshot.timeout,
      reservedConcurrency: environment.snapshot.reservedConcurrency,
      pinnedLiveVersion: settings.liveVersions['snapshot'],
      logRetention: environment.logRetention,
      retainLogs: retain,
      vpc: vpcPlacement,
      environment: {
        ...databaseEnvironment,
        DB_USER: API_DB_USER,
        SNAPSHOTS_BUCKET: props.snapshotsBucket.bucketName,
      },
      policyStatements: [
        new PolicyStatement({
          sid: 'DatabaseConnect',
          actions: ['rds-db:connect'],
          resources: [dbConnectArn(API_DB_USER)],
        }),
        listSnapshots,
        new PolicyStatement({
          sid: 'ReadWriteSnapshots',
          actions: ['s3:GetObject', 's3:PutObject'],
          resources: [props.snapshotsBucket.arnForObjects('snapshots/*')],
        }),
      ],
    });
    // The notification is attached to a re-imported bucket, so its configuration lives in
    // this stack and DataStack never depends on AppStack. The `live` alias is the target, so
    // the pipeline's alias shift also controls which snapshot code runs.
    const snapshotsBucket = Bucket.fromBucketAttributes(this, 'SnapshotsBucketRef', {
      bucketArn: props.snapshotsBucket.bucketArn,
      bucketName: props.snapshotsBucket.bucketName,
    });
    snapshotsBucket.addEventNotification(
      EventType.OBJECT_CREATED,
      new LambdaDestination(this.snapshotFunction.alias),
      { prefix: 'snapshot-requests/' },
    );

    this.migrateFunction = new DemandProFunction(this, 'Migrate', {
      environmentName: envName,
      functionName: 'migrate',
      pinnedLiveVersion: settings.liveVersions['migrate'],
      codeDirectory: join(settings.lambdaBundleDir, 'migrate'),
      memoryMb: environment.migrate.memoryMb,
      timeout: environment.migrate.timeout,
      // One migration at a time, and no more than one extra Aurora connection set.
      reservedConcurrency: 1,
      logRetention: environment.logRetention,
      retainLogs: retain,
      vpc: vpcPlacement,
      environment: { ...databaseEnvironment, DB_USER: MIGRATE_DB_USER },
      policyStatements: [
        new PolicyStatement({
          sid: 'DatabaseConnect',
          actions: ['rds-db:connect'],
          resources: [dbConnectArn(MIGRATE_DB_USER)],
        }),
      ],
    });

    // --- HTTP API -------------------------------------------------------------------------
    this.httpApi = new HttpApi(this, 'HttpApi', {
      apiName: `demandpro-${envName}-api`,
      description: `DemandPro ${envName} API`,
      createDefaultStage: false,
    });
    this.httpApi.addRoutes({
      path: '/api/{proxy+}',
      methods: [HttpMethod.ANY],
      integration: new HttpLambdaIntegration('ApiIntegration', this.apiFunction.alias),
    });
    new HttpStage(this, 'DefaultStage', {
      httpApi: this.httpApi,
      stageName: '$default',
      autoDeploy: true,
      throttle: {
        rateLimit: environment.throttle.rateLimit,
        burstLimit: environment.throttle.burstLimit,
      },
    });

    // --- CloudFront -----------------------------------------------------------------------
    const apiOrigin = new HttpOrigin(Fn.select(2, Fn.split('/', this.httpApi.apiEndpoint)), {
      customHeaders: { [ORIGIN_VERIFY_HEADER]: this.originVerifySecret.secretValue.unsafeUnwrap() },
    });
    const spaRewrite = new CloudFrontFunction(this, 'SpaRewriteFunction', {
      functionName: `demandpro-${envName}-spa-rewrite`,
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(SPA_REWRITE_FUNCTION),
    });

    // Re-imported so that the policy below (and the OAC statement CloudFront adds to it)
    // lives in this stack, not in DataStack.
    const webBucket = Bucket.fromBucketAttributes(this, 'WebBucketRef', {
      bucketArn: props.webBucket.bucketArn,
      bucketName: props.webBucket.bucketName,
    });
    const webBucketPolicy = new BucketPolicy(this, 'WebBucketPolicy', { bucket: webBucket });
    webBucketPolicy.document.addStatements(
      new PolicyStatement({
        sid: 'DenyInsecureTransport',
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ['s3:*'],
        resources: [webBucket.bucketArn, webBucket.arnForObjects('*')],
        conditions: { Bool: { 'aws:SecureTransport': 'false' } },
      }),
    );
    this.distribution = new Distribution(this, 'Distribution', {
      comment: `DemandPro ${envName}`,
      domainNames: [environment.hostname],
      certificate: props.certificate,
      defaultRootObject: 'index.html',
      httpVersion: HttpVersion.HTTP2_AND_3,
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      priceClass: PriceClass.PRICE_CLASS_100,
      ...(props.webAclArn === undefined ? {} : { webAclId: props.webAclArn }),
      defaultBehavior: {
        origin: S3BucketOrigin.withOriginAccessControl(webBucket),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        functionAssociations: [
          { function: spaRewrite, eventType: FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: {
        '/api/*': {
          origin: apiOrigin,
          viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: AllowedMethods.ALLOW_ALL,
          cachePolicy: CachePolicy.CACHING_DISABLED,
          originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        },
      },
    });

    // The OAC statement CDK cannot add to a re-imported bucket: only this distribution reads.
    webBucketPolicy.document.addStatements(
      new PolicyStatement({
        sid: 'AllowCloudFrontRead',
        principals: [new ServicePrincipal('cloudfront.amazonaws.com')],
        actions: ['s3:GetObject'],
        resources: [webBucket.arnForObjects('*')],
        conditions: {
          StringEquals: {
            'AWS:SourceArn': `arn:${this.partition}:cloudfront::${this.account}:distribution/${this.distribution.distributionId}`,
          },
        },
      }),
    );
    Annotations.of(this).acknowledgeWarning(
      '@aws-cdk/aws-cloudfront-origins:updateImportedBucketPolicyOac',
      'The bucket policy is managed explicitly above.',
    );

    // --- DNS ---------------------------------------------------------------------------------
    // Only this environment's alias records are created in the existing zone (§15.14).
    const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: settings.hostedZoneId,
      zoneName: settings.hostedZoneName,
    });
    const target = RecordTarget.fromAlias(new CloudFrontTarget(this.distribution));
    new ARecord(this, 'AliasRecord', { zone, recordName: environment.hostname, target });
    new AaaaRecord(this, 'AliasRecordIpv6', { zone, recordName: environment.hostname, target });

    // --- Outputs for the deploy pipeline (#38) ------------------------------------------------
    new CfnOutput(this, 'DistributionId', { value: this.distribution.distributionId });
    new CfnOutput(this, 'WebBucketName', { value: props.webBucket.bucketName });
    new CfnOutput(this, 'ApiFunctionName', { value: this.apiFunction.function.functionName });
    new CfnOutput(this, 'SnapshotFunctionName', {
      value: this.snapshotFunction.function.functionName,
    });
    new CfnOutput(this, 'MigrateFunctionName', {
      value: this.migrateFunction.function.functionName,
    });
    new CfnOutput(this, 'Hostname', { value: environment.hostname });
  }
}
