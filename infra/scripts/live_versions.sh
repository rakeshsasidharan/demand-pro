#!/usr/bin/env bash
# Prints the version each function's live alias points at, as JSON: {"api":"7","migrate":"3"}.
# Functions without an alias yet (a first deploy, or a Lambda added by a later issue) are left
# out. The pipeline passes the result to `cdk deploy -c liveVersions=...`, so the stack update
# keeps the aliases where they are and a failed migration leaves traffic on the old code.
#
# Usage: live_versions.sh <dev|staging|prod>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"

versions='{}'
for fn in "${DEMANDPRO_FUNCTIONS[@]}"; do
  version="$(alias_version "$(function_name "$env_name" "$fn")")"
  if [ -n "$version" ]; then
    versions="$(jq -c --arg fn "$fn" --arg v "$version" '. + {($fn): $v}' <<<"$versions")"
  fi
done
echo "$versions"
