#!/usr/bin/env bash
# Converts the environment's model to attribute dimensions once (#227, tech spec 4.6). The
# deploy runs it after the smoke test, when the API is live. The model change is a no-op on an
# empty environment and on a model that is already converted, so running it on every deploy is
# safe. It is off until the repository variable CONVERT_ATTRIBUTES is "true": the API must read
# the attribute format everywhere (#228 and the issues after it) before an environment is
# converted, because the tree-model code cannot read the converted document.
#
# The deploy role needs read and write on the environment's log table and data bucket, which it
# does not have (least privilege). Until the owner grants that, the call is denied: the step
# then stops with a warning and the deploy still promotes to prod. Any other failure fails it.
#
# Usage: convert_attributes.sh <dev|prod>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"

if [ "${DEMANDPRO_CONVERT_ATTRIBUTES:-false}" != "true" ]; then
  echo "Attribute conversion is off (set the repository variable CONVERT_ATTRIBUTES to true to run it)."
  exit 0
fi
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
    echo "::warning::The deploy role may not read or write the model yet, so the attribute conversion stopped. Grant it access to the log table and data bucket, then deploy again."
    exit 0
  fi
  exit "$status"
fi
