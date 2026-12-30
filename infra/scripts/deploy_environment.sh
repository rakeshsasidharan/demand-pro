#!/usr/bin/env bash
# Deploys one environment from a prebuilt artefact set (tech spec §15.9). Used by the
# pipeline for dev and prod, so every environment goes through the same steps:
#
#   1. cdk deploy DemandPro-<env>-*   (live aliases stay where they are; the session public key
#      is pinned to its current SSM version)
#   2. publish versions, shift the live aliases
#   3. upload web assets, invalidate /index.html
#   4. smoke test GET /api/health through CloudFront
#   5. delete old Lambda versions: live and the 3 before it are kept (#189)
#
# There is no migrate step: the stored objects carry a format number and a new format ships in
# two releases (design §18.5).
#
# Usage: deploy_environment.sh <dev|prod> <git sha>
# Environment: AWS_ACCOUNT_ID, HOSTED_ZONE_ID (CDK settings), DEMANDPRO_ALERT_EMAIL (so the
#   alarm topic is subscribed and the budgets are created, #41), and the credentials of the
#   OIDC role. The Lambda bundles must be in apps/api/dist/lambda and the web build in
#   apps/web/dist, both unpacked from the artefact built for <git sha>. DEMANDPRO_REPO_ROOT
#   overrides the repository root (the tests use it).
set -euo pipefail
scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=pipeline_common.sh
source "$scripts/pipeline_common.sh"

require_environment "${1:-}"
require_sha "${2:-}"
env_name="$1"
sha="$2"
repo_root="${DEMANDPRO_REPO_ROOT:-$(cd "$scripts/../.." && pwd)}"
[ -n "${DEMANDPRO_ALERT_EMAIL:-}" ] || fail "DEMANDPRO_ALERT_EMAIL is not set; the alarm topic would have no subscriber and the budgets would be skipped"
[ -n "${AWS_ACCOUNT_ID:-}" ] || fail "AWS_ACCOUNT_ID is not set"
[ -n "${HOSTED_ZONE_ID:-}" ] || fail "HOSTED_ZONE_ID is not set"
[ -f "$repo_root/apps/api/dist/lambda/api/index.mjs" ] || fail "Lambda bundles are missing: unpack the build artefact first"
[ -f "$repo_root/apps/web/dist/index.html" ] || fail "web build is missing: unpack the build artefact first"

export DEMANDPRO_ACCOUNT_ID="$AWS_ACCOUNT_ID"
export DEMANDPRO_HOSTED_ZONE_ID="$HOSTED_ZONE_ID"

echo "::group::Read current alias versions"
live_versions="$("$scripts/live_versions.sh" "$env_name")"
echo "$live_versions"
echo "::endgroup::"

# The api Lambda pins its session public key to this version, so a key stored since the last
# deploy reaches the function even when nothing else changed (#99).
key_version="$(session_key_version "$env_name")"
key_context=()
if [ -n "$key_version" ]; then
  key_context=(-c "sessionKeyVersions={\"${env_name}\":\"${key_version}\"}")
  echo "Session public key: version ${key_version}"
fi

# The decommission release (design §19.3, phase D, deploy 1) removes the Aurora cluster from the
# Data stack and the App stack's use of it in one go. CloudFormation refuses to delete an export
# while another stack still imports it, and CDK would update Data (the producer) first, so the
# App stack goes first, on its own. The old Data stack still has its `ClusterEndpoint` output
# exactly while the cluster exists, so this step runs once per environment and never again.
cluster_endpoint="$(stack_output "$env_name" Data ClusterEndpoint 2>/dev/null || true)"
if [ -n "$cluster_endpoint" ] && [ "$cluster_endpoint" != "None" ]; then
  echo "::group::cdk deploy DemandPro-${env_name}-App alone (it stops using the database first)"
  (
    cd "$repo_root"
    pnpm --filter infra exec cdk deploy --exclusively "DemandPro-${env_name}-App" \
      --require-approval never --progress events \
      -c "liveVersions=${live_versions}" ${key_context[@]+"${key_context[@]}"}
  )
  echo "::endgroup::"
fi

echo "::group::cdk deploy DemandPro-${env_name}-*"
(
  cd "$repo_root"
  pnpm --filter infra exec cdk deploy "DemandPro-${env_name}-*" \
    --require-approval never --concurrency 2 --progress events \
    -c "liveVersions=${live_versions}" ${key_context[@]+"${key_context[@]}"}
)
echo "::endgroup::"

echo "::group::Shift live aliases"
manifest_file="$(mktemp)"
trap 'rm -f "$manifest_file"' EXIT
"$scripts/release_lambdas.sh" "$env_name" "$sha" >"$manifest_file"
cat "$manifest_file"
echo "::endgroup::"

echo "::group::Upload web assets"
"$scripts/upload_web.sh" "$env_name" "$sha" "$repo_root/apps/web/dist" "$manifest_file"
"$scripts/invalidate_cache.sh" "$env_name"
echo "::endgroup::"

echo "::group::Smoke test"
hostname="$(stack_output "$env_name" App Hostname)"
"$scripts/smoke_check.sh" "$hostname"
echo "::endgroup::"

echo "::group::Convert the model to attribute dimensions (#227)"
"$scripts/convert_attributes.sh" "$env_name"
echo "::endgroup::"

echo "::group::Prune old Lambda versions"
"$scripts/prune_versions.sh" "$env_name"
echo "::endgroup::"
echo "Deployed ${sha} to ${env_name} (${hostname})"
