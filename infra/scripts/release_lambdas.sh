#!/usr/bin/env bash
# Publishes a version of every function from its current code and shifts the live alias to it.
# Alias updates are atomic and instant; old instances drain on their own (§15.9). Run it only
# after the migration succeeded. Prints the release manifest as JSON on stdout:
#   {"sha":"<sha>","versions":{"api":"8","migrate":"4"}}
# Publishing is idempotent: Lambda returns the existing version when nothing changed.
#
# Usage: release_lambdas.sh <dev|staging|prod> <git sha>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
require_sha "${2:-}"
env_name="$1"
sha="$2"

versions='{}'
for fn in "${DEMANDPRO_FUNCTIONS[@]}"; do
  name="$(function_name "$env_name" "$fn")"
  "$AWS" lambda wait function-updated-v2 --region "$APP_REGION" --function-name "$name" >&2
  version="$("$AWS" lambda publish-version --region "$APP_REGION" --function-name "$name" \
    --description "$sha" --query Version --output text)"
  [[ "$version" =~ ^[1-9][0-9]*$ ]] || fail "publish-version for ${name} returned '${version}'"
  existing="$(alias_version "$name")"
  if [ -z "$existing" ]; then
    "$AWS" lambda create-alias --region "$APP_REGION" --function-name "$name" --name "$LIVE_ALIAS" \
      --function-version "$version" >&2
  elif [ "$existing" != "$version" ]; then
    "$AWS" lambda update-alias --region "$APP_REGION" --function-name "$name" --name "$LIVE_ALIAS" \
      --function-version "$version" >&2
  fi
  echo "${name}: ${LIVE_ALIAS} -> version ${version} (was ${existing:-none})" >&2
  versions="$(jq -c --arg fn "$fn" --arg v "$version" '. + {($fn): $v}' <<<"$versions")"
done
jq -cn --arg sha "$sha" --argjson versions "$versions" '{sha: $sha, versions: $versions}'
