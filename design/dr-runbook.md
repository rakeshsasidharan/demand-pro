# Disaster recovery runbook

Targets (tech spec §15.11): **RPO 5 minutes**, **RTO 2 hours**.

| Layer                               | Protection                                                                                 | Used for                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| Aurora point-in-time recovery (PITR) | Continuous, 14 days in prod, 1 in dev. Restores to any second, RPO about 5 min.             | Bad data, bad import, accidental delete         |
| AWS Backup, same region             | Daily at 05:00 UTC into `demandpro-prod-vault`, kept 14 days                               | Cluster loss                                    |
| AWS Backup, second region           | Each daily backup copied to `demandpro-prod-vault-dr` in **us-east-1**, kept 14 days       | Loss of us-west-2                               |
| Cube snapshots in S3                | Not backed up. They hold no unique data and are rebuilt from Postgres.                    |                                                 |

Everything is in one AWS account. Run commands with an administrator profile
(`--profile dev` in the examples). `<env>` is `prod` unless you are practising on `dev`.

## 0. Decide what happened

1. Check the alert topic mail and the dashboard `demandpro-<env>-overview`.
2. Pick the scenario:
   - **A.** Data is wrong but the cluster is healthy: restore to a point in time (section 1).
   - **B.** The cluster is gone or unusable in us-west-2: restore the latest daily backup (section 2).
   - **C.** us-west-2 is unavailable: restore from the us-east-1 copy (section 3). Treat this as a
     rebuild; only the database is in scope here, the rest is redeployed with CDK.
3. Tell the planners the app is read-only or down, and note the incident time. You need it to
   choose the restore time.

## 1. Point-in-time restore (scenario A)

Choose the restore time **just before** the bad change, in UTC. Aurora cannot restore into the
existing cluster, so you restore into a new one and point the stacks at it.

```sh
ENV=prod
RESTORE_TIME=2026-12-01T09:25:00Z       # last good moment
NEW=demandpro-$ENV-aurora-restored
SG=$(aws rds describe-db-clusters --db-cluster-identifier demandpro-$ENV-aurora \
  --query 'DBClusters[0].VpcSecurityGroups[0].VpcSecurityGroupId' --output text)
SUBNETS=$(aws rds describe-db-clusters --db-cluster-identifier demandpro-$ENV-aurora \
  --query 'DBClusters[0].DBSubnetGroup' --output text)

aws rds restore-db-cluster-to-point-in-time \
  --source-db-cluster-identifier demandpro-$ENV-aurora \
  --db-cluster-identifier "$NEW" \
  --restore-to-time "$RESTORE_TIME" \
  --db-subnet-group-name "$SUBNETS" \
  --vpc-security-group-ids "$SG" \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=8 \
  --enable-iam-database-authentication \
  --tags Key=demandpro:environment,Value=$ENV

aws rds create-db-instance \
  --db-cluster-identifier "$NEW" \
  --db-instance-identifier "$NEW-writer" \
  --db-instance-class db.serverless \
  --engine aurora-postgresql

aws rds wait db-instance-available --db-instance-identifier "$NEW-writer"
```

Use the same `--serverless-v2-scaling-configuration` maximum as the environment (prod 8, dev 2). Then go to section 4.

## 2. Restore from the daily backup (scenario B)

1. Find the newest recovery point:

   ```sh
   aws backup list-recovery-points-by-backup-vault \
     --backup-vault-name demandpro-prod-vault \
     --query 'sort_by(RecoveryPoints,&CreationDate)[-1].[RecoveryPointArn,CreationDate]'
   ```

2. Restore it as a new cluster. Aurora restores need the metadata AWS Backup recorded:

   ```sh
   aws backup get-recovery-point-restore-metadata \
     --backup-vault-name demandpro-prod-vault --recovery-point-arn "$ARN"
   aws backup start-restore-job --recovery-point-arn "$ARN" \
     --iam-role-arn "$(aws iam get-role --role-name AWSBackupDefaultServiceRole --query Role.Arn --output text)" \
     --metadata file://restore-metadata.json
   ```

   In `restore-metadata.json` set `dbclusteridentifier` to `demandpro-prod-aurora-restored`, keep
   the subnet group, security group and `engine` values from the previous command, and set
   `serverlessv2scalingconfiguration` to `MinCapacity=0,MaxCapacity=8`.

3. Add a writer instance as in section 1, then go to section 4.

A daily backup loses up to 24 hours of changes. If the cluster still exists, prefer section 1.

## 3. Restore in us-east-1 (scenario C)

1. List the copy: `aws backup list-recovery-points-by-backup-vault --region us-east-1
   --backup-vault-name demandpro-prod-vault-dr`.
2. Start a restore job in `us-east-1` as in section 2 (use `--region us-east-1`).
3. Rebuilding the application in another region is a new deployment and is out of scope for the RTO
   above. The restored cluster and the vault keep the data safe until the region returns.

## 4. Point the environment at the restored cluster

CDK normally owns the cluster. During recovery, tell `DataStack` to use the restored one with the
`restoredClusters` context. Fetch the values:

```sh
aws rds describe-db-clusters --db-cluster-identifier "$NEW" \
  --query 'DBClusters[0].[Endpoint,DbClusterResourceId,Port]' --output text
```

Deploy (through the pipeline's manual run, or locally):

```sh
pnpm --filter infra cdk deploy "DemandPro-$ENV-*" \
  -c restoredClusters='{"prod":{"identifier":"demandpro-prod-aurora-restored","endpoint":"<endpoint>","resourceId":"<resource id>","port":5432}}'
```

What happens:

- `DataStack` drops the original cluster from its template, and CloudFormation applies that
  cluster's deletion policy:
  - **prod:** `Retain` plus deletion protection, so the cluster stays in AWS for forensics.
  - **dev:** the cluster is **deleted with no snapshot**.

  So in dev, only point the environment at a restored cluster once you are sure you
  no longer need the original. If you might, take a manual snapshot of it first
  (`aws rds create-db-cluster-snapshot`).
- The `api` and `migrate` Lambdas get the new endpoint and `rds-db:connect` on the new cluster's
  resource ID, and the alarms and backup selection follow the new identifier.
- The identifier must start with `demandpro-<env>-`, so an environment cannot be pointed at another
  environment's database. Synth rejects anything else.

Then recreate the database users on the restored cluster if they are missing (the restore copies
them, so normally nothing is needed). Check with the `psql` step in `infra/README.md`.

## 5. Verify

1. `infra/scripts/smoke_check.sh <hostname>`: HTTPS and `GET /api/health` return 200. The first call
   can take about 15 seconds while Aurora resumes.
2. Open the worksheet and check the latest edits against the incident time.
3. Invoke the migrate Lambda once; it must report `appliedNow: 0`.
4. The `api` Lambdas rebuild their cube from Postgres on the next cold start. Cube snapshots in S3
   are keyed by version and are replaced automatically, so no manual cleanup is needed.

## 6. Afterwards

- Keep the old cluster until the incident is closed, then delete it manually
  (`aws rds modify-db-cluster --no-deletion-protection`, then delete) to stop its storage charge.
- Make the restored cluster permanent: either keep the `restoredClusters` context in the pipeline
  configuration, or import the cluster into a normal `DataStack` in a planned change.
- Write a short incident note: timeline, restore time chosen, data lost, follow-ups.

## Restore drill

The acceptance criteria require one drill outside prod, recorded here. There is no staging
environment (#83), so the drill runs on **dev**, which has 1 day of PITR: pick a restore time
within the last 24 hours. AWS Backup runs only in prod, so the cross-region copy below can only be
checked by restoring a prod recovery point into a cluster named `demandpro-dev-…`.
The routine that wrote this runbook has no AWS credentials, so the drill is outstanding.

| Date | Environment | Scenario | Restore time chosen | Time to healthy | Data check | Notes |
| ---- | ----------- | -------- | ------------------- | --------------- | ---------- | ----- |
|      | dev         | A        |                     |                 |            |       |

Things to confirm during the drill, because they could not be verified from code alone:

- The cross-region copy of the daily backup works with the cluster's AWS-managed encryption key. If
  AWS Backup refuses the copy, switch the cluster to a customer-managed key (USD 1 per month) and
  update this runbook.
- The recovery-point restore metadata keys in section 2 match what `get-recovery-point-restore-metadata`
  prints; fix the document if they differ.
- Total time from decision to `smoke_check.sh` passing is within the 2 hour RTO.
