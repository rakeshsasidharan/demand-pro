#!/usr/bin/env bash
# Cleans up what the Aurora decommission leaves behind in one environment (design §19.3,
# phase D, step 3). The stacks retain these, so deleting the stacks does not remove them:
#
#   1. the AWS Backup recovery points, then the two vaults (us-west-2 and us-east-1);
#   2. the RDS-managed master secret of the cluster, if RDS did not delete it;
#   3. the retained Aurora log group /aws/rds/cluster/demandpro-<env>-aurora/postgresql.
#
# It then lists anything of the old backend that is still there: the cluster, its snapshots,
# backup vaults, the master secret, the log group, and the old Network, Backup and BackupVault
# stacks. Safe to run again;
# a resource that is already gone is skipped. Run it by hand, once the decommission release
# is deployed to the environment, with credentials that may delete these resources.
#
# Usage: decommission_cleanup.sh <dev|prod>
# Exit code 1 when the final listing is not empty.
set -euo pipefail
scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pipeline_common.sh
source "$scripts/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"
prefix="demandpro-${env_name}-"
cluster="${prefix}aurora"
west_region="$APP_REGION"
east_region="${DR_REGION:-us-east-1}"
vaults=("${west_region}:${prefix}vault" "${east_region}:${prefix}vault-dr")
log_group="/aws/rds/cluster/${cluster}/postgresql"

# found <command output>: true when a query printed something other than nothing or None.
found() { [ -n "${1:-}" ] && [ "${1}" != "None" ]; }

echo "== Backup vaults"
for entry in "${vaults[@]}"; do
  region="${entry%%:*}"
  vault="${entry#*:}"
  if ! "$AWS" backup describe-backup-vault --region "$region" --backup-vault-name "$vault" >/dev/null 2>&1; then
    echo "  ${vault} (${region}): not there"
    continue
  fi
  points="$("$AWS" backup list-recovery-points-by-backup-vault --region "$region" \
    --backup-vault-name "$vault" --query 'RecoveryPoints[].RecoveryPointArn' --output text)"
  for point in ${points:-}; do
    [ "$point" = "None" ] && continue
    "$AWS" backup delete-recovery-point --region "$region" --backup-vault-name "$vault" \
      --recovery-point-arn "$point"
    echo "  deleted recovery point ${point}"
  done
  "$AWS" backup delete-backup-vault --region "$region" --backup-vault-name "$vault"
  echo "  deleted vault ${vault} (${region})"
done

echo "== Master secret"
# RDS tags the secret it manages with the cluster it belongs to.
secrets="$("$AWS" secretsmanager list-secrets --region "$west_region" \
  --filters "Key=tag-key,Values=aws:rds:primaryDBClusterArn" \
  --query "SecretList[?Tags[?Key=='aws:rds:primaryDBClusterArn' && contains(Value, ':cluster:${cluster}')]].ARN" \
  --output text)"
for secret in ${secrets:-}; do
  [ "$secret" = "None" ] && continue
  "$AWS" secretsmanager delete-secret --region "$west_region" --secret-id "$secret" \
    --force-delete-without-recovery >/dev/null
  echo "  deleted secret ${secret}"
done
found "${secrets:-}" || echo "  none"

echo "== Aurora log group"
existing="$("$AWS" logs describe-log-groups --region "$west_region" --log-group-name-prefix "$log_group" \
  --query 'logGroups[].logGroupName' --output text)"
if found "$existing"; then
  "$AWS" logs delete-log-group --region "$west_region" --log-group-name "$log_group"
  echo "  deleted ${log_group}"
else
  echo "  none"
fi

echo "== What is left"
left=0
remaining="$("$AWS" rds describe-db-clusters --region "$west_region" \
  --query "DBClusters[?starts_with(DBClusterIdentifier, '${prefix}')].DBClusterIdentifier" --output text)"
if found "$remaining"; then echo "  cluster: ${remaining}"; left=1; fi
snapshots="$("$AWS" rds describe-db-cluster-snapshots --region "$west_region" \
  --query "DBClusterSnapshots[?starts_with(DBClusterIdentifier, '${prefix}')].DBClusterSnapshotIdentifier" --output text)"
if found "$snapshots"; then echo "  cluster snapshots: ${snapshots}"; left=1; fi
for entry in "${vaults[@]}"; do
  region="${entry%%:*}"
  vault="${entry#*:}"
  if "$AWS" backup describe-backup-vault --region "$region" --backup-vault-name "$vault" >/dev/null 2>&1; then
    echo "  backup vault: ${vault} (${region})"
    left=1
  fi
done
for entry in "${west_region}:Network" "${west_region}:Backup" "${east_region}:BackupVault"; do
  region="${entry%%:*}"
  stack="DemandPro-${env_name}-${entry#*:}"
  found_stack="$("$AWS" cloudformation describe-stacks --region "$region" \
    --stack-name "$stack" --query 'Stacks[0].StackName' --output text 2>/dev/null || true)"
  if found "$found_stack"; then
    echo "  stack ${found_stack}: still there; destroy it with cdk destroy"
    left=1
  fi
done
[ "$left" -eq 0 ] && echo "  nothing"
exit "$left"
