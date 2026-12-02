#!/usr/bin/env bash
# Rolls an environment back to an earlier release: shifts every live alias to the Lambda
# versions recorded for that release, restores its web build and invalidates index.html.
# Takes seconds. Database migrations are never rolled back (§15.9); they are written to be
# backward compatible, so the previous code runs against the current schema.
#
# Usage: rollback.sh <dev|staging|prod> [target git sha]
# Without a SHA the release before the current one is restored.
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
env_name="$1"
target="${2:-}"

current="$(read_release_json "$env_name" "${RELEASES_PREFIX}/current.json")"
[ -n "$current" ] || fail "no release has been recorded for ${env_name}; nothing to roll back to"
current_sha="$(jq -r '.sha // empty' <<<"$current")"
if [ -z "$target" ]; then
  target="$(jq -r '.previousSha // empty' <<<"$current")"
  [ -n "$target" ] || fail "${env_name} has no previous release recorded; pass the target SHA"
fi
require_sha "$target"
[ "$target" != "$current_sha" ] || fail "${target} is already the current release of ${env_name}"

manifest="$(read_release_json "$env_name" "${RELEASES_PREFIX}/${target}/manifest.json")"
[ -n "$manifest" ] || fail "release ${target} was never stored for ${env_name}"

for fn in "${DEMANDPRO_FUNCTIONS[@]}"; do
  version="$(jq -r --arg fn "$fn" '.versions[$fn] // empty' <<<"$manifest")"
  if [ -z "$version" ]; then
    echo "${fn}: not part of release ${target}; left unchanged" >&2
    continue
  fi
  name="$(function_name "$env_name" "$fn")"
  "$AWS" lambda update-alias --region "$APP_REGION" --function-name "$name" --name "$LIVE_ALIAS" \
    --function-version "$version" >/dev/null
  echo "${name}: ${LIVE_ALIAS} -> version ${version}"
done

copy_release_to_root "$env_name" "$target"
invalidate_index "$env_name" >/dev/null
write_current_release "$env_name" "$target" "$current_sha"
echo "Rolled ${env_name} back to ${target} (was ${current_sha})"
