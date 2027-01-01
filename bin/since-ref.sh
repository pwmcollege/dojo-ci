#!/usr/bin/env bash

set -euo pipefail

base=${BASE_SHA:-}
only=${ONLY:-}

emit() {
  echo "since=$1" >> "${GITHUB_OUTPUT:-/dev/stdout}"
  echo "$2"
}

if [[ -n "${only//[[:space:]]/}" ]]; then
  emit "" "Scope: explicit selection"
elif [ "${MODE:-auto}" = "all" ]; then
  emit "" "Scope: all"
elif [ "${MODE:-auto}" != "auto" ]; then
  echo "Invalid selection mode: $MODE" >&2
  exit 1
elif [ -n "${BASE_REF:-}" ]; then
  if ! commit=$(git rev-parse --verify --quiet "$BASE_REF^{commit}"); then
    echo "Unknown base ref: $BASE_REF" >&2
    exit 1
  fi

  emit "$commit" "Base: $commit"
elif [ -n "$base" ] && git cat-file -e "$base^{commit}" 2>/dev/null; then
  emit "$base" "Base: $base"
else
  emit "" "Scope: all (no base commit)"
fi
