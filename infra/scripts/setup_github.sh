#!/usr/bin/env bash
# One-time GitHub setup for the deploy pipeline (tech spec §15.9, #38), run by the repo owner
# with an authenticated gh CLI that may administer the repository.
#
#   - repository variables AWS_ACCOUNT_ID, AWS_DEPLOY_ROLE_ARN, AWS_DIFF_ROLE_ARN, AWS_REGION
#     and HOSTED_ZONE_ID (ALERT_EMAIL is set separately by the owner and left untouched)
#   - GitHub Environments `staging` and `prod`, each requiring the reviewer to approve a deploy
#
# Usage: setup_github.sh <aws account id> <hosted zone id> <reviewer github login> [owner/repo]
# The role ARNs are derived from the account ID, so nothing account-specific lives in the repo.
set -euo pipefail

GH="${GH:-gh}"
account_id="${1:-}"
hosted_zone_id="${2:-}"
reviewer="${3:-}"
repository="${4:-rakeshsasidharan/demand-pro}"

if [ -z "$account_id" ] || [ -z "$hosted_zone_id" ] || [ -z "$reviewer" ]; then
  echo "usage: setup_github.sh <aws account id> <hosted zone id> <reviewer github login> [owner/repo]" >&2
  exit 2
fi
if ! [[ "$account_id" =~ ^[0-9]{12}$ ]]; then
  echo "error: the AWS account ID must be 12 digits" >&2
  exit 2
fi

set_variable() {
  "$GH" variable set "$1" --repo "$repository" --body "$2"
  echo "set variable $1"
}

set_variable AWS_ACCOUNT_ID "$account_id"
set_variable AWS_REGION us-west-2
set_variable HOSTED_ZONE_ID "$hosted_zone_id"
set_variable AWS_DEPLOY_ROLE_ARN "arn:aws:iam::${account_id}:role/demandpro-github-deploy"
set_variable AWS_DIFF_ROLE_ARN "arn:aws:iam::${account_id}:role/demandpro-github-diff"

reviewer_id="$("$GH" api "users/${reviewer}" --jq .id)"
for environment in staging prod; do
  # prevent_self_review stays off: the owner is the only reviewer and approves their own merge.
  "$GH" api -X PUT "repos/${repository}/environments/${environment}" \
    --input - >/dev/null <<JSON
{
  "reviewers": [{ "type": "User", "id": ${reviewer_id} }],
  "prevent_self_review": false,
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
JSON
  # Only main may deploy to an environment (the deploy role's trust policy agrees).
  "$GH" api -X POST "repos/${repository}/environments/${environment}/deployment-branch-policies" \
    -f name=main -f type=branch >/dev/null 2>&1 || true
  echo "configured environment ${environment} (reviewer ${reviewer})"
done
