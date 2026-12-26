import { CfnWaitConditionHandle, Stack, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * What is left of prod's `BackupStack` (the AWS Backup plan of the Aurora cluster) for the
 * decommission release (design §19.3, phase D, deploy 1). The old stack imports the cluster's
 * ARN from the Data stack, and CloudFormation refuses to delete the cluster's export while it
 * does. A stack that leaves the CDK app is never updated, so the stack stays in the app with
 * nothing in it: the deploy empties it, which drops the import, and the Data stack, which
 * depends on it, deletes the cluster after. The vault has a `RETAIN` policy, so it outlives
 * the update for `decommission_cleanup.sh`. Deploy 2 destroys the stack.
 */
export class RetiredBackupStack extends Stack {
  public constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    // A template needs at least one resource; a wait condition handle costs nothing and does
    // nothing.
    new CfnWaitConditionHandle(this, 'Retired');
  }
}
