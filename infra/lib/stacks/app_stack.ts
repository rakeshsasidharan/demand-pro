import {
  Annotations,
  Duration,
  CfnDynamicReference,
  CfnDynamicReferenceService,
  CfnOutput,
  Fn,
  RemovalPolicy,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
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
import { Rule, Schedule } from 'aws-cdk-lib/aws-events';
import { SfnStateMachine } from 'aws-cdk-lib/aws-events-targets';
import {
  Choice,
  Condition,
  DefinitionBody,
  Fail,
  JsonPath,
  StateMachine,
  Succeed,
  TaskInput,
  Wait,
  WaitTime,
} from 'aws-cdk-lib/aws-stepfunctions';
import { CallAwsService, LambdaInvoke } from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { LambdaFunction } from 'aws-cdk-lib/aws-events-targets';
import { StartingPosition } from 'aws-cdk-lib/aws-lambda';
import { HttpOrigin, S3BucketOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import type { IVpc, ISecurityGroup } from 'aws-cdk-lib/aws-ec2';
import { AnyPrincipal, Effect, PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import type { IDatabaseCluster } from 'aws-cdk-lib/aws-rds';
import { AaaaRecord, ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import { Bucket, BucketPolicy, EventType, type IBucket } from 'aws-cdk-lib/aws-s3';
import { LambdaDestination } from 'aws-cdk-lib/aws-s3-notifications';
import { CfnSecret, Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { StringListParameter, StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { join } from 'node:path';
import {
  DR_REGION,
  namePrefix,
  parameterPath,
  secretName,
  type EnvironmentConfig,
  type InfraSettings,
} from '../config';
import { DemandProFunction } from '../constructs/demandpro_function';
import { logAccessStatements, type LogResources } from '../log_access';
import { DATABASE_NAME } from './data_stack';

/** Database users the Lambdas connect as through IAM authentication (tech spec §15.8). */
export const API_DB_USER = 'app_user';
export const MIGRATE_DB_USER = 'migrator';

/** Uploads under this prefix start the import Lambda. */
export const IMPORTS_PREFIX = 'imports/';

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
  /** The log table, stream and data bucket. Nothing reads them until the switch (#152). */
  readonly logAccess: LogResources;
  /** The DR bucket in us-east-1 for the daily bundle (design §7.4). */
  readonly drBucketName: string;
  /** Names the compactor, projection consumer and garbage collector read from their environment. */
  readonly logTableName: string;
  readonly dataBucketName: string;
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

/**
 * `{{resolve:ssm:<name>:<version>}}` when the deploy pipeline passed the parameter's current
 * version, otherwise the unversioned form. CloudFormation resolves a dynamic reference only when
 * the resource changes, so pinning the version is what makes a newly stored key reach the
 * function on the next deploy (#99).
 */
export function sessionPublicKeyReference(
  parameterName: string,
  version: string | undefined,
): string {
  return new CfnDynamicReference(
    CfnDynamicReferenceService.SSM,
    version === undefined ? parameterName : `${parameterName}:${version}`,
  ).toString();
}

export class AppStack extends Stack {
  public readonly distribution: Distribution;
  public readonly httpApi: HttpApi;
  public readonly apiFunction: DemandProFunction;
  public readonly authFunction: DemandProFunction;
  public readonly migrateFunction: DemandProFunction;
  public readonly importFunction: DemandProFunction;
  public readonly snapshotFunction: DemandProFunction;
  public readonly compactionFunction: DemandProFunction;
  public readonly projectionFunction: DemandProFunction;
  public readonly gcFunction: DemandProFunction;
  public readonly drBundleFunction: DemandProFunction | undefined;
  public readonly drBundleMachine: StateMachine | undefined;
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
    const googleSecret = new CfnSecret(this, 'GoogleOAuthSecret', {
      name: secretName(envName, 'google-oauth'),
      description: 'Google OAuth client as JSON {client_id, client_secret} (set by the owner)',
    });
    googleSecret.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const signingKeySecret = new CfnSecret(this, 'SessionSigningKeySecret', {
      name: secretName(envName, 'session-signing-key'),
      description: 'ES256 session signing key, PKCS#8 PEM (set by the owner)',
    });
    signingKeySecret.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const accessParameters: StringListParameter[] = [];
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
      accessParameters.push(parameter);
    }
    // The public half of the session key is not secret. The api Lambda runs in the VPC with
    // no SSM endpoint, so the value is resolved at deploy time into its environment. It stays
    // `UNSET` (every session is rejected) until the owner stores the key and the pipeline deploys
    // again; see the runbook and sessionPublicKeyReference.
    const publicKeyParameter = new StringParameter(this, 'SessionPublicKeyParameter', {
      parameterName: parameterPath(envName, 'session-public-key'),
      description: 'PEM public key that verifies session JWTs (set by the owner)',
      stringValue: ALLOWLIST_PLACEHOLDER,
    });
    publicKeyParameter.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const appOrigin = `https://${environment.hostname}`;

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
        APP_ORIGIN: appOrigin,
        SESSION_PUBLIC_KEY: sessionPublicKeyReference(
          publicKeyParameter.parameterName,
          settings.sessionKeyVersions[envName],
        ),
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
          resources: [
            props.snapshotsBucket.arnForObjects('snapshot-requests/*'),
            props.snapshotsBucket.arnForObjects('compaction-requests/*'),
          ],
        }),
        ...logAccessStatements('api', props.logAccess),
      ],
    });

    this.apiFunction.node.addDependency(publicKeyParameter);

    // The auth Lambda runs outside the VPC so it can reach Google, SSM and Secrets Manager
    // without paid endpoints (§15.1). It is the only function allowed to read the access
    // lists and the Google and signing-key secrets (§15.8).
    this.authFunction = new DemandProFunction(this, 'Auth', {
      environmentName: envName,
      functionName: 'auth',
      pinnedLiveVersion: settings.liveVersions['auth'],
      codeDirectory: join(settings.lambdaBundleDir, 'auth'),
      memoryMb: environment.auth.memoryMb,
      timeout: environment.auth.timeout,
      reservedConcurrency: environment.auth.reservedConcurrency,
      logRetention: environment.logRetention,
      retainLogs: retain,
      environment: {
        APP_ORIGIN: appOrigin,
        AUTH_MODE: 'session',
        GOOGLE_SECRET_ARN: googleSecret.ref,
        SESSION_KEY_SECRET_ARN: signingKeySecret.ref,
        ACCESS_PARAMETER_PATH: parameterPath(envName, 'access'),
        ORIGIN_VERIFY_SECRET: this.originVerifySecret.secretValue.unsafeUnwrap(),
      },
      policyStatements: [
        new PolicyStatement({
          sid: 'ReadAccessLists',
          actions: ['ssm:GetParameter'],
          resources: accessParameters.map((parameter) => parameter.parameterArn),
        }),
        new PolicyStatement({
          sid: 'ReadAuthSecrets',
          actions: ['secretsmanager:GetSecretValue'],
          resources: [googleSecret.ref, signingKeySecret.ref],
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
        ...logAccessStatements('snapshot', props.logAccess),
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

    // Folds a scenario's log into a new base when a marker lands under compaction-requests/
    // (design §5.4). It reads the log and writes bases only, and sits outside the VPC: it needs
    // no database. The `snapshot` log role is exactly its access: read the log, advance the base
    // pointer, put `bases/`. Two at a time at most; a repeat is harmless.
    this.compactionFunction = new DemandProFunction(this, 'Compaction', {
      environmentName: envName,
      functionName: 'compaction',
      codeDirectory: join(settings.lambdaBundleDir, 'compaction'),
      memoryMb: environment.compaction.memoryMb,
      timeout: environment.compaction.timeout,
      reservedConcurrency: environment.compaction.reservedConcurrency,
      pinnedLiveVersion: settings.liveVersions['compaction'],
      logRetention: environment.logRetention,
      retainLogs: retain,
      environment: {
        LOG_TABLE_NAME: props.logTableName,
        DATA_BUCKET: props.dataBucketName,
      },
      policyStatements: logAccessStatements('snapshot', props.logAccess),
    });
    snapshotsBucket.addEventNotification(
      EventType.OBJECT_CREATED,
      new LambdaDestination(this.compactionFunction.alias),
      { prefix: 'compaction-requests/' },
    );

    // Reads the table stream and writes the audit trail and the model log (design §5.6). It is
    // the only role allowed to write those partitions, and it sits outside the VPC: it needs no
    // database. Replayed batches are harmless, because every item is keyed by version and index.
    this.projectionFunction = new DemandProFunction(this, 'Projection', {
      environmentName: envName,
      functionName: 'projection',
      codeDirectory: join(settings.lambdaBundleDir, 'projection'),
      memoryMb: environment.projection.memoryMb,
      timeout: environment.projection.timeout,
      reservedConcurrency: environment.projection.reservedConcurrency,
      pinnedLiveVersion: settings.liveVersions['projection'],
      logRetention: environment.logRetention,
      retainLogs: retain,
      environment: {
        LOG_TABLE_NAME: props.logTableName,
        DATA_BUCKET: props.dataBucketName,
      },
      policyStatements: logAccessStatements('projectionConsumer', props.logAccess),
    });
    // A table restored from a backup has a stream label only AWS knows: its mapping is created
    // by hand after the restore (runbook), so a wildcard ARN gets none.
    if (!props.logAccess.streamArn.endsWith('/stream/*')) {
      this.projectionFunction.alias.addEventSourceMapping('LogStream', {
        eventSourceArn: props.logAccess.streamArn,
        startingPosition: StartingPosition.TRIM_HORIZON,
        batchSize: 100,
        maxBatchingWindow: Duration.seconds(1),
        reportBatchItemFailures: true,
        retryAttempts: 10,
        bisectBatchOnError: true,
      });
    }

    // Once a day: retires blobs nothing references, and deletes those retired for 16 days
    // (design §7.2). The only function with s3:DeleteObject, on the three blob prefixes of the
    // data bucket. It never touches an item. One run at a time, and a missed run only delays
    // collection, so there is no retry storm to guard against.
    this.gcFunction = new DemandProFunction(this, 'Gc', {
      environmentName: envName,
      functionName: 'gc',
      codeDirectory: join(settings.lambdaBundleDir, 'gc'),
      memoryMb: environment.gc.memoryMb,
      timeout: environment.gc.timeout,
      reservedConcurrency: 1,
      pinnedLiveVersion: settings.liveVersions['gc'],
      logRetention: environment.logRetention,
      retainLogs: retain,
      environment: {
        LOG_TABLE_NAME: props.logTableName,
        DATA_BUCKET: props.dataBucketName,
      },
      policyStatements: logAccessStatements('garbageCollector', props.logAccess),
    });
    new Rule(this, 'GcSchedule', {
      ruleName: `${namePrefix(envName)}gc-daily`,
      description: 'Daily blob garbage collection (design §7.2)',
      schedule: Schedule.rate(Duration.days(1)),
      targets: [new LambdaFunction(this.gcFunction.alias, { retryAttempts: 0 })],
    });

    // The daily DR bundle (design §7.4): skip an idle day, export the
    // table into the DR bucket, copy the blobs the export references, write the manifest last,
    // keep the last 7 bundles. The Lambda does the steps that need code; Step Functions waits for
    // the export, so nothing sits idle and an idle day costs a few state transitions.
    {
      const drBucketArn = `arn:${this.partition}:s3:::${props.drBucketName}`;
      const drBundle = new DemandProFunction(this, 'DrBundle', {
        environmentName: envName,
        functionName: 'dr-bundle',
        codeDirectory: join(settings.lambdaBundleDir, 'dr-bundle'),
        memoryMb: environment.drBundle.memoryMb,
        timeout: environment.drBundle.timeout,
        reservedConcurrency: 1,
        pinnedLiveVersion: settings.liveVersions['dr-bundle'],
        logRetention: environment.logRetention,
        retainLogs: retain,
        environment: {
          LOG_TABLE_NAME: props.logTableName,
          DATA_BUCKET: props.dataBucketName,
          DR_BUCKET: props.drBucketName,
          DR_REGION: DR_REGION,
        },
        policyStatements: [
          ...logAccessStatements('drBundle', props.logAccess),
          // The DR bucket belongs to this job: it lists it, copies blobs and manifests in, and
          // prunes what falls out of the last 7 bundles.
          new PolicyStatement({
            sid: 'DrBundleBucket',
            actions: ['s3:ListBucket'],
            resources: [drBucketArn],
          }),
          new PolicyStatement({
            sid: 'DrBundleObjects',
            actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
            resources: [`${drBucketArn}/*`],
          }),
        ],
      });
      this.drBundleFunction = drBundle;

      const check = new LambdaInvoke(this, 'DrCheck', {
        lambdaFunction: drBundle.alias,
        payload: TaskInput.fromObject({ step: 'check' }),
        payloadResponseOnly: true,
        resultPath: '$.check',
      });
      const startExport = new CallAwsService(this, 'DrStartExport', {
        service: 'dynamodb',
        action: 'exportTableToPointInTime',
        parameters: {
          TableArn: props.logAccess.tableArn,
          ExportTime: JsonPath.numberAt('$.check.exportTimeSeconds'),
          S3Bucket: props.drBucketName,
          S3Prefix: JsonPath.stringAt('$.check.exportPrefix'),
          ExportFormat: 'DYNAMODB_JSON',
          ExportType: 'FULL_EXPORT',
        },
        iamResources: [props.logAccess.tableArn, `${props.logAccess.tableArn}/export/*`],
        additionalIamStatements: [
          new PolicyStatement({
            actions: ['s3:AbortMultipartUpload', 's3:PutObject', 's3:PutObjectAcl'],
            resources: [`${drBucketArn}/*`],
          }),
        ],
        resultSelector: { exportArn: JsonPath.stringAt('$.ExportDescription.ExportArn') },
        resultPath: '$.export',
      });
      const wait = new Wait(this, 'DrWaitForExport', {
        time: WaitTime.duration(Duration.minutes(1)),
      });
      const describeExport = new CallAwsService(this, 'DrDescribeExport', {
        service: 'dynamodb',
        action: 'describeExport',
        parameters: { ExportArn: JsonPath.stringAt('$.export.exportArn') },
        iamResources: [`${props.logAccess.tableArn}/export/*`],
        resultSelector: { status: JsonPath.stringAt('$.ExportDescription.ExportStatus') },
        resultPath: '$.exportStatus',
      });
      const finish = new LambdaInvoke(this, 'DrFinish', {
        lambdaFunction: drBundle.alias,
        payload: TaskInput.fromObject({
          step: 'finish',
          at: JsonPath.numberAt('$.check.at'),
          exportArn: JsonPath.stringAt('$.export.exportArn'),
          fingerprint: JsonPath.objectAt('$.check.fingerprint'),
        }),
        payloadResponseOnly: true,
        resultPath: '$.finish',
      });
      const idle = new Succeed(this, 'DrIdleDay', {
        comment: 'Nothing moved since the last bundle',
      });
      const done = new Succeed(this, 'DrBundleDone');
      const failed = new Fail(this, 'DrExportFailed', {
        error: 'ExportFailed',
        cause: 'The table export did not complete',
      });
      const waitLoop = wait
        .next(describeExport)
        .next(
          new Choice(this, 'DrExportDone')
            .when(Condition.stringEquals('$.exportStatus.status', 'COMPLETED'), finish.next(done))
            .when(Condition.stringEquals('$.exportStatus.status', 'FAILED'), failed)
            .otherwise(wait),
        );
      this.drBundleMachine = new StateMachine(this, 'DrBundleMachine', {
        stateMachineName: `${namePrefix(envName)}dr-bundle`,
        definitionBody: DefinitionBody.fromChainable(
          check.next(
            new Choice(this, 'DrMoved')
              .when(Condition.booleanEquals('$.check.moved', false), idle)
              .otherwise(startExport.next(waitLoop)),
          ),
        ),
        timeout: Duration.hours(3),
      });
      new Rule(this, 'DrBundleSchedule', {
        ruleName: `${namePrefix(envName)}dr-bundle-daily`,
        description: 'Daily DR bundle (design §7.4)',
        schedule: Schedule.cron({ minute: '23', hour: '10' }),
        targets: [new SfnStateMachine(this.drBundleMachine)],
      });
    }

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

    // Runs the #13 import service when a file lands in imports/ (§15.2). One import at a
    // time: imports take the model lock and must not multiply Aurora connections.
    this.importFunction = new DemandProFunction(this, 'Import', {
      environmentName: envName,
      functionName: 'import',
      pinnedLiveVersion: settings.liveVersions['import'],
      codeDirectory: join(settings.lambdaBundleDir, 'import'),
      memoryMb: environment.import.memoryMb,
      timeout: environment.import.timeout,
      reservedConcurrency: 1,
      logRetention: environment.logRetention,
      retainLogs: retain,
      vpc: vpcPlacement,
      environment: {
        ...databaseEnvironment,
        DB_USER: API_DB_USER,
        IMPORTS_BUCKET: props.importsBucket.bucketName,
      },
      policyStatements: [
        new PolicyStatement({
          sid: 'ImportDatabaseConnect',
          actions: ['rds-db:connect'],
          resources: [dbConnectArn(API_DB_USER)],
        }),
        // The import Lambda only reads the uploaded files; the API creates them through
        // presigned URLs.
        new PolicyStatement({
          sid: 'ReadImportFiles',
          actions: ['s3:GetObject'],
          resources: [props.importsBucket.arnForObjects(`${IMPORTS_PREFIX}*`)],
        }),
        // A finished import asks for a compaction (design §5.4): a marker whose key names the
        // scenario. It only creates markers; nothing here reads them.
        new PolicyStatement({
          sid: 'RequestCompaction',
          actions: ['s3:PutObject'],
          resources: [props.snapshotsBucket.arnForObjects('compaction-requests/*')],
        }),
        ...logAccessStatements('import', props.logAccess),
      ],
    });
    // The bucket is re-imported here so the notification, its permission and the custom
    // resource that registers it live in this stack, not in DataStack (which would make the
    // stacks depend on each other).
    const importsBucket = Bucket.fromBucketAttributes(this, 'ImportsBucketRef', {
      bucketArn: props.importsBucket.bucketArn,
      bucketName: props.importsBucket.bucketName,
    });
    importsBucket.addEventNotification(
      EventType.OBJECT_CREATED,
      new LambdaDestination(this.importFunction.alias),
      { prefix: IMPORTS_PREFIX },
    );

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
    this.httpApi.addRoutes({
      path: '/auth/{proxy+}',
      methods: [HttpMethod.ANY],
      integration: new HttpLambdaIntegration('AuthIntegration', this.authFunction.alias),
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
        // Sign-in, refresh and sign-out. Never cached; cookies and the Origin header are
        // forwarded so the Lambda can set and check them.
        '/auth/*': {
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
    new CfnOutput(this, 'AuthFunctionName', { value: this.authFunction.function.functionName });
    new CfnOutput(this, 'SnapshotFunctionName', {
      value: this.snapshotFunction.function.functionName,
    });
    new CfnOutput(this, 'ImportFunctionName', {
      value: this.importFunction.function.functionName,
    });
    new CfnOutput(this, 'MigrateFunctionName', {
      value: this.migrateFunction.function.functionName,
    });
    new CfnOutput(this, 'Hostname', { value: environment.hostname });
  }
}
