import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { BackupPlan, BackupPlanRule, BackupResource, BackupVault } from 'aws-cdk-lib/aws-backup';
import { Schedule } from 'aws-cdk-lib/aws-events';
import type { Construct } from 'constructs';
import { DR_REGION, namePrefix, type EnvironmentConfig } from '../config';

/** Name of the disaster-recovery vault in the second region. */
export function drVaultName(environment: EnvironmentConfig): string {
  return `${namePrefix(environment.name)}vault-dr`;
}

export interface BackupVaultStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
}

/**
 * Destination vault in us-east-1 for the daily prod Aurora backup copy (§15.11). us-east-1 is
 * already CDK-bootstrapped for the certificates, so DR adds no new region. Storage is the only
 * charge.
 */
export class BackupVaultStack extends Stack {
  public readonly vault: BackupVault;

  public constructor(scope: Construct, id: string, props: BackupVaultStackProps) {
    super(scope, id, props);
    this.vault = new BackupVault(this, 'DrVault', {
      backupVaultName: drVaultName(props.environment),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new CfnOutput(this, 'DrVaultArn', { value: this.vault.backupVaultArn });
  }
}

export interface BackupStackProps extends StackProps {
  readonly environment: EnvironmentConfig;
  readonly clusterArn: string;
  /** Account that owns both vaults. Used to build the destination vault ARN. */
  readonly account: string;
}

/**
 * AWS Backup plan for the prod Aurora cluster: a daily backup in us-west-2, copied to the
 * vault in us-east-1 (tech spec §15.11). RPO of 5 minutes comes from Aurora point-in-time
 * recovery; this plan covers the loss of the region. Cube snapshots are never backed up.
 */
export class BackupStack extends Stack {
  public readonly vault: BackupVault;
  public readonly plan: BackupPlan;

  public constructor(scope: Construct, id: string, props: BackupStackProps) {
    super(scope, id, props);
    const { environment } = props;
    const retention = environment.aurora.backupRetention;

    this.vault = new BackupVault(this, 'Vault', {
      backupVaultName: `${namePrefix(environment.name)}vault`,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const drVault = BackupVault.fromBackupVaultArn(
      this,
      'DrVault',
      `arn:${this.partition}:backup:${DR_REGION}:${props.account}:backup-vault:${drVaultName(environment)}`,
    );

    this.plan = new BackupPlan(this, 'Plan', {
      backupPlanName: `${namePrefix(environment.name)}daily`,
      backupVault: this.vault,
      backupPlanRules: [
        new BackupPlanRule({
          ruleName: 'daily-with-dr-copy',
          scheduleExpression: Schedule.cron({ minute: '0', hour: '5' }),
          startWindow: Duration.hours(1),
          completionWindow: Duration.hours(4),
          deleteAfter: retention,
          copyActions: [{ destinationBackupVault: drVault, deleteAfter: retention }],
        }),
      ],
    });
    this.plan.addSelection('AuroraCluster', {
      backupSelectionName: `${namePrefix(environment.name)}aurora`,
      resources: [BackupResource.fromArn(props.clusterArn)],
    });
  }
}
