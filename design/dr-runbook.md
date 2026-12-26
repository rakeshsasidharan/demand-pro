# Disaster recovery runbook

Targets (tech spec §15.11): **RPO 5 minutes**, **RTO 2 hours** for a restore in us-west-2. The loss of the whole region
has an RPO of up to 24 hours. Design: `design/storage-consistency-protocol.md` §7.2 to §7.5.

| Layer                            | Protection                                                                                                                  | Used for                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| DynamoDB point-in-time recovery  | Continuous, 14 days in prod, 1 in dev, on `demandpro-<env>-log`. Restores to any second.                                    | Bad data, bad import, accidental delete         |
| Versioned data bucket            | `demandpro-<env>-data-<account>`: a delete only adds a marker, noncurrent versions stay 7 days. Never restored as a whole.   | A blob deleted by mistake                       |
| Blob garbage collection          | A blob is deleted only after it was unreferenced for 16 days, which is the 14-day window plus 2 days of margin (§7.2).      | A restore finds every blob its table names      |
| Daily DR bundle in **us-east-1** | `demandpro-<env>-dr-<account>`: a table export and every blob it references, plus a manifest written last. Last 7 kept.     | Loss of us-west-2                               |

Everything is in one AWS account. Run commands with an administrator profile (`--profile dev` in the examples).
`<env>` is `prod` unless you are practising on `dev`. Both environments have the bundle, so the drill below runs on dev.

## 0. Decide what happened

1. Check the alert topic mail and the dashboard `demandpro-<env>-overview`.
2. Pick the scenario:
   - **A.** Data is wrong but the table is healthy: restore to a point in time (section 1).
   - **B.** A blob is missing from the data bucket: undo the delete (section 2).
   - **C.** us-west-2 is unavailable: restore from the newest complete bundle in us-east-1 (section 3).
3. Tell the planners the app is read-only or down, and note the incident time. You need it to choose the restore time.

## 1. Point-in-time restore of the table (scenario A)

Choose the restore time **just before** the bad change, in UTC. It must be within the last 14 days (dev: 1 day). DynamoDB
cannot restore into the existing table, so you restore into a new one and point the stacks at it. The blobs need no
restore: S3 holds every blob the old table named, and every blob the restored table names (§7.2 keeps them).

```sh
ENV=prod
RESTORE_TIME=2026-12-01T09:25:00Z       # last good moment
OLD=demandpro-$ENV-log
NEW=demandpro-$ENV-log-restored

aws dynamodb restore-table-to-point-in-time \
  --source-table-name "$OLD" --target-table-name "$NEW" \
  --restore-date-time "$RESTORE_TIME"
aws dynamodb wait table-exists --table-name "$NEW"
```

A restored table does not carry every setting. Set them before the app uses it:

```sh
aws dynamodb update-time-to-live --table-name "$NEW" \
  --time-to-live-specification Enabled=true,AttributeName=ttl
aws dynamodb update-table --table-name "$NEW" \
  --stream-specification StreamEnabled=true,StreamViewType=NEW_IMAGE
aws dynamodb update-continuous-backups --table-name "$NEW" \
  --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true
```

The new stream has its own label. The audit projection (`AUDIT#`, `MODELLOG`) is part of the table, so it comes back as
it was at the restore time; the projection function reads the new stream from its label once you create its event source
mapping by hand (the deploy cannot know the label of a restored table):

```sh
STREAM=$(aws dynamodb describe-table --table-name "$NEW" --query 'Table.LatestStreamArn' --output text)
aws lambda create-event-source-mapping --function-name demandpro-$ENV-projection:live \
  --event-source-arn "$STREAM" --starting-position TRIM_HORIZON --batch-size 100 \
  --function-response-types ReportBatchItemFailures --maximum-retry-attempts 10 --bisect-batch-on-function-error
```

Point the environment at the new table and deploy (through the pipeline's manual run, or locally):

```sh
pnpm --filter infra cdk deploy "DemandPro-$ENV-*" -c restoredTables='{"prod":"demandpro-prod-log-restored"}'
```

The table name must start with `demandpro-<env>-`, so an environment cannot be pointed at another environment's table.
The function roles, the alarms and the DR bundle follow the new name.

Then run the **reference check** (section 4) against the restored table and the data bucket.

## 2. A blob was deleted by mistake (scenario B)

Only the garbage collector can delete, and only after 16 days. If a blob is missing anyway, the bucket is versioned: a
delete leaves a marker, and the object comes back by deleting the marker within 7 days.

```sh
BUCKET=demandpro-$ENV-data-<account>
KEY=bases/<scenario>/<blob>
aws s3api list-object-versions --bucket "$BUCKET" --prefix "$KEY" \
  --query 'DeleteMarkers[?IsLatest].[Key,VersionId]' --output text
aws s3api delete-object --bucket "$BUCKET" --key "$KEY" --version-id <delete marker version id>
```

If the marker is gone too, restore the blob from the newest bundle that names it (section 3, step 2) and copy it back.

## 3. Loss of us-west-2 (scenario C)

The bundle holds a table export and every blob it names. A bundle is complete only if its manifest exists: the workflow
writes it last.

```sh
DR=demandpro-$ENV-dr-<account>
aws s3 ls "s3://$DR/bundles/" --region us-east-1            # newest complete bundle: the last folder with a manifest
aws s3 cp "s3://$DR/bundles/<T>/manifest.json" - --region us-east-1
```

1. **Pick** the newest `bundles/<T>/manifest.json`. The manifest names the export (`exportPrefix`), the model head and
   every referenced key. RPO is the age of that bundle, up to 24 hours.
2. **Import the table** into a new table in us-east-1 from the export. It takes minutes at this size.

```sh
aws dynamodb import-table --region us-east-1 \
  --s3-bucket-source S3Bucket=$DR,S3KeyPrefix=exports/<T>/AWSDynamoDB/<export id>/data/ \
  --input-format DYNAMODB_JSON --input-compression-type GZIP \
  --table-creation-parameters '{"TableName":"demandpro-'$ENV'-log","AttributeDefinitions":[{"AttributeName":"pk","AttributeType":"S"},{"AttributeName":"sk","AttributeType":"S"}],"KeySchema":[{"AttributeName":"pk","KeyType":"HASH"},{"AttributeName":"sk","KeyType":"RANGE"}],"BillingMode":"PAY_PER_REQUEST"}'
```

3. **Enable** TTL on `ttl`, the `NEW_IMAGE` stream and point-in-time recovery on the new table, as in section 1.
4. **Check the references** against the DR bucket (section 4). Every blob the manifest names must exist there.
5. **Deploy** the stacks in us-east-1 pointing at that table and the DR bucket (it holds the blobs under the same keys),
   with the identity and secrets setup of tech spec §15.4, which this change does not touch. RTO is bounded by deploying the
   whole app in a new region.

## 4. The reference check

Read-only. Every base pointer, entry and the model head of a table must name a blob that exists in the bucket.

```sh
pnpm --filter @demandpro/api check:references <table> <bucket> [region]
```

It prints the number of blobs checked and every `MISSING <key>`, and exits 1 when anything is missing. If the model
document itself is missing it says so first. Run it after every restore, **before** letting planners in. A missing blob
after a section 1 restore means the restore time was older than 14 days (or 1 in dev); restore to a later time.

## 5. Verify

1. `infra/scripts/smoke_check.sh <hostname>`: HTTPS and `GET /api/health` return 200.
2. Open the worksheet and check the latest edits against the incident time.
3. History (`GET /cells/history`) can trail commits by about a second; after a restore it has the rows up to the restore
   time, and the projection fills in the rest from the new stream.
4. The `api` Lambdas rebuild each scenario from the base pointer and the log on the next use.

## 6. Afterwards

- Keep the old table until the incident is closed (prod has deletion protection), then delete it to stop its storage charge.
- Make the restored table permanent: keep the `restoredTables` context in the pipeline configuration, or import the table
  into a normal `DataStack` in a planned change.
- Write a short incident note: timeline, restore time chosen, data lost, follow-ups.

## Restore drill

Run on **dev** (1 day of PITR). The routine that wrote this runbook has no AWS credentials, so the drill is outstanding.

| Date | Environment | Scenario | Restore time or bundle | Time to healthy | Reference check | Notes |
| ---- | ----------- | -------- | ---------------------- | --------------- | --------------- | ----- |
|      | dev         | A        |                        |                 |                 |       |
|      | dev         | C        |                        |                 |                 |       |

Things to confirm during the drill, because they could not be verified from code alone:

- The state machine `demandpro-<env>-dr-bundle` completes: run it once by hand (`aws stepfunctions start-execution`), then
  check that `bundles/<T>/manifest.json` exists and lists every key.
- `ExportTableToPointInTime` into a bucket in another region works with the state machine's role, and
  `check:references` passes on a table imported from that export against the DR bucket.
- The `aws dynamodb` and `aws lambda` flags in sections 1 and 3 match the CLI version in use; fix the document if they differ.
- Total time from decision to `smoke_check.sh` passing is within the 2 hour RTO.

---

# Appendix: Aurora procedures (remove with the database, #153)

The database still serves the app until the switch (#152) and its removal (#153). Until then its own backups are the ones
below. After #153 delete this appendix.

### 0. Decide what happened

1. Check the alert topic mail and the dashboard `demandpro-<env>-overview`.
2. Pick the scenario:
   - **A.** Data is wrong but the cluster is healthy: restore to a point in time (section 1).
   - **B.** The cluster is gone or unusable in us-west-2: restore the latest daily backup (section 2).
   - **C.** us-west-2 is unavailable: restore from the us-east-1 copy (section 3). Treat this as a
     rebuild; only the database is in scope here, the rest is redeployed with CDK.
3. Tell the planners the app is read-only or down, and note the incident time. You need it to
   choose the restore time.

### 1. Point-in-time restore (scenario A)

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

### 2. Restore from the daily backup (scenario B)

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

### 3. Restore in us-east-1 (scenario C)

1. List the copy: `aws backup list-recovery-points-by-backup-vault --region us-east-1
   --backup-vault-name demandpro-prod-vault-dr`.
2. Start a restore job in `us-east-1` as in section 2 (use `--region us-east-1`).
3. Rebuilding the application in another region is a new deployment and is out of scope for the RTO
   above. The restored cluster and the vault keep the data safe until the region returns.

### 4. Point the environment at the restored cluster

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

### 5. Verify

1. `infra/scripts/smoke_check.sh <hostname>`: HTTPS and `GET /api/health` return 200. The first call
   can take about 15 seconds while Aurora resumes.
2. Open the worksheet and check the latest edits against the incident time.
3. Invoke the migrate Lambda once; it must report `appliedNow: 0`.
4. The `api` Lambdas rebuild their cube from Postgres on the next cold start. Cube snapshots in S3
   are keyed by version and are replaced automatically, so no manual cleanup is needed.

### 6. Afterwards

- Keep the old cluster until the incident is closed, then delete it manually
  (`aws rds modify-db-cluster --no-deletion-protection`, then delete) to stop its storage charge.
- Make the restored cluster permanent: either keep the `restoredClusters` context in the pipeline
  configuration, or import the cluster into a normal `DataStack` in a planned change.
- Write a short incident note: timeline, restore time chosen, data lost, follow-ups.

### Restore drill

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
