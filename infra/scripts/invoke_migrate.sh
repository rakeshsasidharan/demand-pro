#!/usr/bin/env bash
# Runs the environment's migrate Lambda and fails unless it reports success. Migrations are
# idempotent, so a failure is retried a few times: the first attempt can hit an Aurora cluster
# that is still resuming from 0 ACU. When every attempt fails the pipeline stops here, before
# any alias moves (§15.9). The unqualified function runs the code `cdk deploy` just uploaded.
#
# Usage: invoke_migrate.sh <dev|staging|prod>
# Environment: MIGRATE_ATTEMPTS (default 3), MIGRATE_RETRY_SECONDS (default 30)
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"
attempts="${MIGRATE_ATTEMPTS:-3}"
retry_seconds="${MIGRATE_RETRY_SECONDS:-30}"
function_to_invoke="$(function_name "$env_name" migrate)"

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

for attempt in $(seq 1 "$attempts"); do
  echo "Migration attempt ${attempt}/${attempts} on ${function_to_invoke}"
  rm -f "$workdir/payload.json"
  status=0
  response="$("$AWS" lambda invoke --region "$APP_REGION" --function-name "$function_to_invoke" \
    --cli-read-timeout 900 --cli-binary-format raw-in-base64-out --payload '{}' \
    --output json "$workdir/payload.json")" || status=$?
  function_error="$(jq -r '.FunctionError // empty' <<<"$response" 2>/dev/null || true)"
  if [ "$status" -eq 0 ] && [ -z "$function_error" ]; then
    echo "Migration succeeded:"
    cat "$workdir/payload.json"
    echo
    exit 0
  fi
  echo "Migration attempt ${attempt} failed (exit ${status}${function_error:+, ${function_error}})." >&2
  [ -f "$workdir/payload.json" ] && cat "$workdir/payload.json" >&2 && echo >&2
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$retry_seconds"
  fi
done
fail "migration failed after ${attempts} attempts; no alias was moved"
