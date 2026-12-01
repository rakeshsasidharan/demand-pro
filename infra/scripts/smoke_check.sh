#!/usr/bin/env bash
# Post-deploy check of one environment's public hostname (tech spec §15.14, #42).
#
# Usage: smoke_check.sh <hostname> [api-endpoint] [web-bucket-url]
#
#   hostname        e.g. dev.demandpro.rpillai.dev
#   api-endpoint    optional raw API Gateway URL; must answer 403 without the origin header
#   web-bucket-url  optional raw S3 bucket URL; must answer 403 without CloudFront
#
# Checks: HTTPS with a valid certificate, GET /api/health through CloudFront, and, when
# given, that the origins cannot be reached directly. Exits non-zero on the first failure.
# CURL can be set to a different curl binary (the tests do this).
set -euo pipefail

CURL="${CURL:-curl}"
HOSTNAME_TO_CHECK="${1:-}"
API_ENDPOINT="${2:-}"
WEB_BUCKET_URL="${3:-}"

if [ -z "$HOSTNAME_TO_CHECK" ]; then
  echo "usage: smoke_check.sh <hostname> [api-endpoint] [web-bucket-url]" >&2
  exit 2
fi

fail() {
  echo "FAIL: $1" >&2
  exit 1
}

# Aurora can take about 15 s to resume, so the health check retries for up to a minute.
check_health() {
  local attempt response status body
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
    response="$("$CURL" --silent --max-time 20 --write-out $'\n%{http_code}' \
      "https://${HOSTNAME_TO_CHECK}/api/health" || true)"
    status="${response##*$'\n'}"
    body="${response%$'\n'*}"
    if [ "$status" = "200" ]; then
      case "$body" in
        *'"status":"ok"'*)
          echo "ok: https://${HOSTNAME_TO_CHECK}/api/health -> 200 ${body}"
          return 0
          ;;
        *) fail "unexpected health body: ${body}" ;;
      esac
    fi
    echo "health attempt ${attempt}: HTTP ${status:-none}, retrying" >&2
    sleep "${SMOKE_RETRY_SECONDS:-5}"
  done
  fail "GET /api/health through CloudFront did not return 200"
}

expect_forbidden() {
  local label="$1" url="$2" status
  status="$("$CURL" --silent --output /dev/null --write-out '%{http_code}' --max-time 20 "$url" || true)"
  if [ "$status" != "403" ]; then
    fail "${label} answered HTTP ${status:-none} without CloudFront, expected 403"
  fi
  echo "ok: ${label} is not reachable directly (403)"
}

# --fail makes curl return non-zero on HTTP errors; TLS errors fail without -k.
"$CURL" --silent --show-error --fail --output /dev/null --max-time 20 "https://${HOSTNAME_TO_CHECK}/" \
  || fail "https://${HOSTNAME_TO_CHECK}/ is not served over valid HTTPS"
echo "ok: https://${HOSTNAME_TO_CHECK}/ served over HTTPS with a valid certificate"

check_health

if [ -n "$API_ENDPOINT" ]; then
  expect_forbidden "API Gateway" "${API_ENDPOINT%/}/api/health"
fi
if [ -n "$WEB_BUCKET_URL" ]; then
  expect_forbidden "S3 web bucket" "${WEB_BUCKET_URL%/}/index.html"
fi
echo "smoke check passed for ${HOSTNAME_TO_CHECK}"
