#!/usr/bin/env bash
# Converts the environment's model to attribute dimensions once (#227, #275, tech spec 4.6). The
# deploy runs it after the smoke test, when the API is live. The model change is a no-op on an
# empty environment and on a model that is already converted ("already in the attribute format;
# nothing to do"), so it runs on every deploy.
#
# The deploy role reads and writes the model partitions of the log table and the model document
# prefix of the data bucket (DeployAccessStack). Any failure, AccessDenied included, fails the
# step, so a conversion that did not happen can never pass silently. The conversion summary
# (what was dropped) is printed in the job log.
#
# Usage: convert_attributes.sh <dev|prod>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"

: "${AWS_ACCOUNT_ID:?AWS_ACCOUNT_ID is required}"

repo_root="${DEMANDPRO_REPO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
output=""
status=0
output="$(
  cd "$repo_root"
  LOG_TABLE_NAME="demandpro-${env_name}-log" \
    DATA_BUCKET="demandpro-${env_name}-data-${AWS_ACCOUNT_ID}" \
    pnpm convert:attributes 2>&1
)" || status=$?
echo "$output"
if [ "$status" -ne 0 ]; then
  if [[ "$output" == *AccessDenied* ]]; then
    echo "::error::The deploy role may not read or write the model, so the attribute conversion failed. Redeploy DemandPro-DeployAccess, then deploy again."
  fi
  exit "$status"
fi
