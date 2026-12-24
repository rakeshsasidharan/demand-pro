import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { BlockPublicAccess, Bucket, BucketEncryption } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import { namePrefix, type EnvironmentConfig } from '../config';

/** Name of the DR bucket. Deterministic, so the workflow in us-west-2 can name it without a reference. */
export function drBucketName(environment: EnvironmentConfig, account: string): string {
  return `${namePrefix(environment.name)}dr-${account}`;
}

export interface DrBucketStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly account: string;
}

/**
 * The DR bucket in us-east-1 (design §7.4): the daily table exports, the blobs they reference and
 * the bundle manifests. The workflow prunes it itself (the last 7 bundles), so no lifecycle rule
 * expires objects. Storage is the only charge on an idle day. Dev has one too, so the restore
 * drill of the runbook can be practised there.
 */
export class DrBucketStack extends Stack {
  public readonly bucket: Bucket;

  public constructor(scope: Construct, id: string, props: DrBucketStackProps) {
    super(scope, id, props);
    this.bucket = new Bucket(this, 'DrBucket', {
      bucketName: drBucketName(props.environment, props.account),
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      // Prod keeps its bundles when the stack goes; dev, where the drill is practised, does not.
      removalPolicy: props.environment.protected ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !props.environment.protected,
      lifecycleRules: [
        { id: 'abort-multipart', abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
    });
    new CfnOutput(this, 'DrBucketName', { value: this.bucket.bucketName });
  }
}
