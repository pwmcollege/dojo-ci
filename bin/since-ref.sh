#!/usr/bin/env bash
# Empty base ref selects the full suite.

set -euo pipefail

base=${BASE_SHA:-}

emit() {
  echo "since=$1" >> "${GITHUB_OUTPUT:-/dev/stdout}"
  echo "$2"
}

if [ "${MODE:-auto}" != "auto" ]; then
  emit "" "Scope: all"
elif [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
  emit "$base" "Base: $base"
else
  emit "" "Scope: all (no base commit)"
fi
