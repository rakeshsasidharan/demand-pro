#!/usr/bin/env bash
# Deletes old published versions of every DemandPro function (#189). Each deploy publishes a
# version per function and nothing else removes them, so without this they pile up against the
# 75 GB per-region code storage quota. Run it after the smoke test, so a deploy that fails
# keeps every version it may need to roll back to.
#
# Per function it keeps:
#   - the version the live alias points at,
#   - the KEEP_OLDER_VERSIONS newest versions below it (the rollback targets),
#   - every version newer than live (left by a rollback: the roll-forward targets),
#   - every version any alias points at.
# A function without a live alias yet is left alone.
#
# The deploy role gets the permissions in DemandPro-DeployAccess, which the owner deploys by
# hand. Until that stack is updated the calls are denied: the step then stops with a warning,
# so the deploy still promotes to prod. Any other failure fails the step.
#
# Usage: prune_versions.sh <dev|prod>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"

# run_lambda <args...>: runs a lambda call. AccessDenied returns DENIED (see the header); any
# other failure prints the error and returns its status.
DENIED=77
run_lambda() {
  local output status=0
  output="$("$AWS" lambda "$@" --region "$APP_REGION" 2>&1)" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "$output"
  elif [[ "$output" == *AccessDenied* ]]; then
    return "$DENIED"
  else
    echo "$output" >&2
    return "$status"
  fi
}

# stop <status>: ends the script after a failed call. A denied call only warns, so the deploy
# still promotes to prod before the owner updates DemandPro-DeployAccess.
stop() {
  if [ "$1" -eq "$DENIED" ]; then
    echo "::warning::The deploy role may not list or delete Lambda versions yet, so pruning stopped. Deploy DemandPro-DeployAccess (infra/README.md) to grant it."
    exit 0
  fi
  exit "$1"
}

deleted_total=0
for fn in "${DEMANDPRO_FUNCTIONS[@]}"; do
  name="$(function_name "$env_name" "$fn")"
  live="$(alias_version "$name")"
  if [ -z "$live" ]; then
    echo "${name}: no ${LIVE_ALIAS} alias yet; nothing pruned" >&2
    continue
  fi
  published="$(run_lambda list-versions-by-function --function-name "$name" \
    --query 'Versions[].Version' --output text)" || stop "$?"
  aliased="$(run_lambda list-aliases --function-name "$name" \
    --query 'Aliases[].FunctionVersion' --output text)" || stop "$?"

  # Published version numbers, newest first ($LATEST is not a published version).
  versions="$(tr '\t ' '\n\n' <<<"$published" | { grep -E '^[0-9]+$' || true; } | sort -rn)"
  keep=" ${live} $(tr '\t\n' '  ' <<<"$aliased") "
  older=0
  doomed=()
  for version in $versions; do
    if [ "$version" -ge "$live" ] || [[ "$keep" == *" ${version} "* ]]; then
      continue
    fi
    if [ "$older" -lt "$KEEP_OLDER_VERSIONS" ]; then
      older=$((older + 1))
      continue
    fi
    doomed+=("$version")
  done

  for version in ${doomed[@]+"${doomed[@]}"}; do
    run_lambda delete-function --function-name "$name" --qualifier "$version" >/dev/null ||
      stop "$?"
  done
  deleted_total=$((deleted_total + ${#doomed[@]}))
  echo "${name}: kept ${LIVE_ALIAS} ${live} and ${older} older; deleted ${#doomed[@]}${doomed[0]+ (${doomed[*]})}" >&2
done

echo "Pruned ${deleted_total} old Lambda versions in ${env_name}"
