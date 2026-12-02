import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { SubnetType, type ISecurityGroup, type IVpc } from 'aws-cdk-lib/aws-ec2';
import {
  AuroraPostgresEngineVersion,
  ClusterInstance,
  Credentials,
  DatabaseCluster,
  DatabaseClusterEngine,
  type IDatabaseCluster,
  SubnetGroup,
} from 'aws-cdk-lib/aws-rds';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { namePrefix, type EnvironmentConfig, type RestoredCluster } from '../config';

export interface DataStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly vpc: IVpc;
  readonly databaseSecurityGroup: ISecurityGroup;
  /**
   * Disaster recovery: use this hand-restored cluster instead of creating one (tech spec
   * §15.11). The cluster must already live in this environment's VPC and security group.
   */
  readonly restoredCluster?: RestoredCluster;
}

/** Name of the Aurora master user. Application code never connects as this user. */
export const MASTER_USERNAME = 'demandpro_admin';
export const DATABASE_NAME = 'demandpro';

/**
 * Aurora Serverless v2 PostgreSQL 16 (min 0 ACU, auto-pause, IAM authentication,
 * RDS-managed master secret) and the three S3 buckets (tech spec §15.8).
 */
export class DataStack extends Stack {
  public readonly cluster: IDatabaseCluster;
  public readonly webBucket: Bucket;
  public readonly importsBucket: Bucket;
  public readonly snapshotsBucket: Bucket;

  public constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const { environment } = props;
    const prefix = namePrefix(environment.name);
    const retainData = environment.protected;

    this.cluster =
      props.restoredCluster !== undefined
        ? DatabaseCluster.fromDatabaseClusterAttributes(this, 'RestoredAurora', {
            clusterIdentifier: props.restoredCluster.identifier,
            clusterEndpointAddress: props.restoredCluster.endpoint,
            clusterResourceIdentifier: props.restoredCluster.resourceId,
            port: props.restoredCluster.port,
            securityGroups: [props.databaseSecurityGroup],
          })
        : new DatabaseCluster(this, 'Aurora', {
            clusterIdentifier: `${prefix}aurora`,
            engine: DatabaseClusterEngine.auroraPostgres({
              version: AuroraPostgresEngineVersion.VER_16_13,
            }),
            credentials: Credentials.fromUsername(MASTER_USERNAME),
            // RDS creates and rotates the master secret itself, so no password is ever in a template.
            manageMasterUserPassword: true,
            defaultDatabaseName: DATABASE_NAME,
            writer: ClusterInstance.serverlessV2('Writer', { publiclyAccessible: false }),
            serverlessV2MinCapacity: 0,
            serverlessV2MaxCapacity: environment.aurora.maxAcu,
            serverlessV2AutoPauseDuration: environment.aurora.autoPause,
            vpc: props.vpc,
            vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
            subnetGroup: new SubnetGroup(this, 'SubnetGroup', {
              subnetGroupName: `${prefix}aurora`,
              description: `DemandPro ${environment.name} Aurora subnets`,
              vpc: props.vpc,
              vpcSubnets: { subnetType: SubnetType.PRIVATE_ISOLATED },
              removalPolicy: RemovalPolicy.DESTROY,
            }),
            securityGroups: [props.databaseSecurityGroup],
            iamAuthentication: true,
            storageEncrypted: true,
            backup: { retention: environment.aurora.backupRetention },
            deletionProtection: environment.protected,
            removalPolicy: retainData
              ? RemovalPolicy.RETAIN
              : environment.name === 'staging'
                ? RemovalPolicy.SNAPSHOT
                : RemovalPolicy.DESTROY,
            cloudwatchLogsExports: ['postgresql'],
            cloudwatchLogsRetention: environment.logRetention,
          });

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

    new CfnOutput(this, 'ClusterEndpoint', { value: this.cluster.clusterEndpoint.hostname });
  }
}
