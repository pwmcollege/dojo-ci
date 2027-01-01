#!/usr/bin/env bash

set -euo pipefail

args=(
  . --plan-only --workflow --explain
  --since "$SINCE"
  --only "$ONLY"
  --results "$RUNNER_TEMP/dojo-ci-plan"
)

if [ "$HAS_KEY" = true ]; then
  args+=(--expect-unlock)
elif [ "$ALLOW_LOCKED" != true ]; then
  args+=(--missing-key)
fi

exec "$(dirname "$0")/solve.sh" "${args[@]}"
