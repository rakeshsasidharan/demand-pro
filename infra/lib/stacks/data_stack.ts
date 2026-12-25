import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import {
  AttributeType,
  BillingMode,
  StreamViewType,
  Table,
  TableEncryption,
  type ITable,
} from 'aws-cdk-lib/aws-dynamodb';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { namePrefix, type EnvironmentConfig } from '../config';

export interface DataStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  /**
   * Disaster recovery: use this table, restored by hand from a point in time, instead of
   * `demandpro-<env>-log` (design §7.3).
   */
  readonly restoredTableName?: string;
}

/**
 * The log table and the S3 buckets (tech spec §15.8, design §2). The Aurora cluster that used to
 * live here is gone (design §19.3, phase D).
 */
export class DataStack extends Stack {
  public readonly webBucket: Bucket;
  public readonly importsBucket: Bucket;
  public readonly snapshotsBucket: Bucket;
  /** The scenario log and its pointers (design/storage-consistency-protocol.md §2). */
  public readonly logTable: ITable;
  /** ARN of the table's stream: exact for a table created here, labelled `*` for a restored one. */
  public readonly logStreamArn: string;
  /** Immutable blobs: `deltas/`, `bases/` and `models/` (design §2). */
  public readonly dataBucket: Bucket;

  public constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { environment } = props;
    const prefix = namePrefix(environment.name);
    const retainData = environment.protected;

    const bucketDefaults = {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      removalPolicy: retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    };

    // Bucket names are global, so the account ID keeps them unique without being hard-coded.
    // The web bucket has no resource policy here: AppStack owns it, because the CloudFront
    // OAC statement refers to the distribution and would otherwise make the stacks cyclic.
    // For the same reason it cannot use autoDeleteObjects: empty it before destroying dev.
    this.webBucket = new Bucket(this, 'WebBucket', {
      ...bucketDefaults,
      // Previous builds are kept under their build-SHA prefix for rollback (§15.9).
      bucketName: `${prefix}web-${this.account}`,
    });
    this.importsBucket = new Bucket(this, 'ImportsBucket', {
      ...bucketDefaults,
      enforceSSL: true,
      autoDeleteObjects: !retainData,
      bucketName: `${prefix}imports-${this.account}`,
      lifecycleRules: [
        {
          id: 'expire-imports',
          expiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });
    this.snapshotsBucket = new Bucket(this, 'SnapshotsBucket', {
      ...bucketDefaults,
      enforceSSL: true,
      autoDeleteObjects: !retainData,
      bucketName: `${prefix}snapshots-${this.account}`,
      // Snapshots hold no unique data: they are rebuilt from Postgres (§15.2).
      lifecycleRules: [
        {
          id: 'expire-snapshots',
          expiration: Duration.days(7),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // The data bucket holds the blobs of the log. Only the garbage collector deletes from it;
    // a delete leaves a noncurrent version for 7 days, so a mistaken one can still be undone
    // (§7.2). Current objects never expire.
    this.dataBucket = new Bucket(this, 'DataBucket', {
      ...bucketDefaults,
      enforceSSL: true,
      versioned: true,
      autoDeleteObjects: !retainData,
      bucketName: `${prefix}data-${this.account}`,
      lifecycleRules: [
        {
          id: 'expire-noncurrent-versions',
          noncurrentVersionExpiration: Duration.days(7),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
    });

    // The log table is on demand, so it costs nothing while idle. The newest entry of a
    // scenario is its version, and a conditional put on `V#<next>` is the lock (§2).
    if (props.restoredTableName !== undefined) {
      this.logTable = Table.fromTableName(this, 'RestoredLogTable', props.restoredTableName);
      // The restored table has its own stream, whose label is only known in AWS.
      this.logStreamArn = `${this.logTable.tableArn}/stream/*`;
    } else {
      const table = new Table(this, 'LogTable', {
        tableName: `${prefix}log`,
        partitionKey: { name: 'pk', type: AttributeType.STRING },
        sortKey: { name: 'sk', type: AttributeType.STRING },
        billingMode: BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: 'ttl',
        stream: StreamViewType.NEW_IMAGE,
        pointInTimeRecoverySpecification: {
          pointInTimeRecoveryEnabled: true,
          recoveryPeriodInDays: 14,
        },
        encryption: TableEncryption.AWS_MANAGED,
        deletionProtection: environment.protected,
        removalPolicy: retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      });
      this.logTable = table;
      this.logStreamArn = table.tableStreamArn ?? `${table.tableArn}/stream/*`;
    }
    new CfnOutput(this, 'LogTableName', { value: this.logTable.tableName });
    new CfnOutput(this, 'DataBucketName', { value: this.dataBucket.bucketName });
  }
}
