#!/usr/bin/env bash
# Shared helpers of the deploy pipeline scripts (tech spec §15.9, #38). Sourced, never run.
#
# Every script talks to AWS through "$AWS" (default: aws) so the tests can substitute a stub.
# Credentials come from the GitHub OIDC role the workflow assumed; nothing here reads keys,
# and the account ID is only ever taken from the AWS_ACCOUNT_ID variable.

# Short names of every Lambda that has a `live` alias. A test fails when this list and the
# CDK app disagree, so a function added in a later issue cannot silently skip the alias shift.
DEMANDPRO_FUNCTIONS=(api auth import migrate snapshot compaction projection gc dr-bundle)

AWS="${AWS:-aws}"
APP_REGION="${AWS_REGION:-us-west-2}"
LIVE_ALIAS="live"
# Published versions kept below the live one, as rollback targets (#189).
KEEP_OLDER_VERSIONS=3
RELEASES_PREFIX="releases"

fail() {
  echo "error: $1" >&2
  exit 1
}

# require_environment <name>: dev or prod only.
require_environment() {
  case "${1:-}" in
    dev | prod) ;;
    *) fail "environment must be dev or prod (got '${1:-}')" ;;
  esac
}

# require_sha <sha>: a full 40-character git SHA, so it can never escape its S3 prefix.
require_sha() {
  [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]] || fail "sha must be a full 40-character git commit SHA (got '${1:-}')"
}

function_name() { echo "demandpro-$1-$2"; }

web_bucket() {
  [ -n "${AWS_ACCOUNT_ID:-}" ] || fail "AWS_ACCOUNT_ID is not set"
  echo "demandpro-$1-web-${AWS_ACCOUNT_ID}"
}

# stack_output <env> <stack> <output key>
stack_output() {
  "$AWS" cloudformation describe-stacks --region "$APP_REGION" \
    --stack-name "DemandPro-$1-$2" \
    --query "Stacks[0].Outputs[?OutputKey=='$3'].OutputValue | [0]" --output text
}

# alias_version <function name>: the version the live alias points at, or nothing when the
# function or alias does not exist yet. Any other failure stops the caller.
alias_version() {
  local output status=0
  output="$("$AWS" lambda get-alias --region "$APP_REGION" --function-name "$1" \
    --name "$LIVE_ALIAS" --query FunctionVersion --output text 2>&1)" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "$output"
  elif [[ "$output" == *ResourceNotFoundException* ]]; then
    return 0
  else
    echo "$output" >&2
    return "$status"
  fi
}

# session_key_version <env>: the version of the session public key parameter, or nothing when
# it does not exist yet (before the first deploy). Any other failure stops the caller (#99).
session_key_version() {
  local output status=0
  output="$("$AWS" ssm get-parameter --region "$APP_REGION" \
    --name "/demandpro/$1/session-public-key" --query Parameter.Version --output text 2>&1)" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "$output"
  elif [[ "$output" == *ParameterNotFound* ]]; then
    return 0
  else
    echo "$output" >&2
    return "$status"
  fi
}

# read_release_json <env> <key>: prints the object, or nothing when it does not exist.
read_release_json() {
  local bucket output status=0
  bucket="$(web_bucket "$1")"
  output="$("$AWS" s3 cp --region "$APP_REGION" "s3://${bucket}/$2" - 2>&1)" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "$output"
  elif [[ "$output" == *"does not exist"* || "$output" == *NoSuchKey* || "$output" == *"(404)"* ]]; then
    return 0
  else
    echo "$output" >&2
    return "$status"
  fi
}

# invalidate_index <env>: index.html is the only file that names the current build.
invalidate_index() {
  local distribution
  distribution="$(stack_output "$1" App DistributionId)"
  [ -n "$distribution" ] && [ "$distribution" != "None" ] || fail "no CloudFront distribution found for $1"
  "$AWS" cloudfront create-invalidation --distribution-id "$distribution" --paths '/index.html' \
    --query Invalidation.Id --output text
}

# copy_release_to_root <env> <sha>: makes a stored build the live one by copying
# releases/<sha>/ over the bucket root on the server side. Hashed assets go first and
# index.html, the only file that refers to them, goes last, so no visitor sees an index that
# names files that are not there yet. Cache headers were set when the build was stored and
# S3-to-S3 copies keep them.
copy_release_to_root() {
  local bucket source
  bucket="$(web_bucket "$1")"
  source="s3://${bucket}/${RELEASES_PREFIX}/$2"
  "$AWS" s3 cp --region "$APP_REGION" "${source}/" "s3://${bucket}/" --recursive \
    --exclude 'manifest.json' --exclude 'index.html' --only-show-errors
  "$AWS" s3 cp --region "$APP_REGION" "${source}/index.html" "s3://${bucket}/index.html" \
    --only-show-errors
}

# write_current_release <env> <sha> <previous sha or empty>
write_current_release() {
  local bucket
  bucket="$(web_bucket "$1")"
  jq -cn --arg sha "$2" --arg previous "$3" \
    '{sha: $sha, previousSha: (if $previous == "" then null else $previous end)}' |
    "$AWS" s3 cp --region "$APP_REGION" - "s3://${bucket}/${RELEASES_PREFIX}/current.json" \
      --content-type application/json --cache-control 'no-store' --only-show-errors
}
