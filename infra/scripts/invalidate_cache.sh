#!/usr/bin/env bash
# Invalidates /index.html in the environment's CloudFront distribution (§15.9). Hashed assets
# never change under their names, so nothing else needs invalidating.
#
# Usage: invalidate_cache.sh <dev|staging|prod>
set -euo pipefail
# shellcheck source=pipeline_common.sh
source "$(dirname "${BASH_SOURCE[0]}")/pipeline_common.sh"

require_environment "${1:-}"
invalidation="$(invalidate_index "$1")"
echo "Invalidated /index.html (${invalidation})"
