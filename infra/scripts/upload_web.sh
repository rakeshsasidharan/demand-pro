#!/usr/bin/env bash
# Stores a web build under releases/<sha>/ (kept for rollback, §15.9), makes it the live
# build and records it as the current release. Hashed files under assets/ are immutable,
# index.html is no-cache, everything else caches for an hour. Old hashed files stay in the
# bucket root, so a browser holding the previous index.html keeps working during the switch.
#
# Usage: upload_web.sh <dev|staging|prod> <git sha> <dist directory> <release manifest file>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
require_sha "${2:-}"
env_name="$1"
sha="$2"
dist="${3:-}"
manifest="${4:-}"
[ -f "$dist/index.html" ] || fail "'${dist}' is not a web build: index.html is missing"
[ -f "$manifest" ] || fail "release manifest '${manifest}' not found"
[ "$(jq -r .sha "$manifest")" = "$sha" ] || fail "release manifest does not belong to ${sha}"

bucket="$(web_bucket "$env_name")"
target="s3://${bucket}/${RELEASES_PREFIX}/${sha}"

if [ -d "$dist/assets" ]; then
  "$AWS" s3 cp --region "$APP_REGION" "$dist/assets" "${target}/assets" --recursive \
    --cache-control 'public,max-age=31536000,immutable' --only-show-errors
fi
"$AWS" s3 cp --region "$APP_REGION" "$dist" "${target}/" --recursive \
  --exclude 'assets/*' --exclude 'index.html' \
  --cache-control 'public,max-age=3600' --only-show-errors
"$AWS" s3 cp --region "$APP_REGION" "$dist/index.html" "${target}/index.html" \
  --content-type 'text/html; charset=utf-8' --cache-control 'no-cache' --only-show-errors
"$AWS" s3 cp --region "$APP_REGION" "$manifest" "${target}/manifest.json" \
  --content-type application/json --cache-control 'no-store' --only-show-errors

# Make this build the live one, then record it. A re-run of the same SHA keeps the earlier
# previousSha, so redeploying never makes a release its own rollback target.
current="$(read_release_json "$env_name" "${RELEASES_PREFIX}/current.json")"
[ -n "$current" ] || current='{}'
previous="$(jq -r '.previousSha // empty' <<<"$current")"
current_sha="$(jq -r '.sha // empty' <<<"$current")"
if [ -n "$current_sha" ] && [ "$current_sha" != "$sha" ]; then
  previous="$current_sha"
fi

copy_release_to_root "$env_name" "$sha"
write_current_release "$env_name" "$sha" "$previous"
echo "Web build ${sha} is live in ${bucket} (previous: ${previous:-none})"
