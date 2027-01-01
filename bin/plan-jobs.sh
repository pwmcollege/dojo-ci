#!/usr/bin/env bash

set -euo pipefail

args=(
  . --plan-only
  --since "$SINCE"
  --only "$ONLY"
  --isolate "$ISOLATE"
  --tests-dir "$TESTS_DIR"
  --max-parallel "$MAX_PARALLEL"
  --target-jobs "$TARGET_JOBS"
  --challenges-per-job "$CHALLENGES_PER_JOB"
  --workers "$WORKERS"
  --attempts "$ATTEMPTS"
  --init-timeout "$INIT_TIMEOUT"
  --timeout "$TEST_TIMEOUT"
  --timeout-minutes "$TIMEOUT_MINUTES"
  --disk-cleanup "$DISK_CLEANUP"
  --disk-reserve-gib "$DISK_RESERVE_GIB"
  --pull-policy "$PULL_POLICY"
  --summary-mode "$SUMMARY_MODE"
  --results "$RUNNER_TEMP/dojo-ci-plan"
)

if [ "$REQUIRE_SOLVE" = true ]; then
  args+=(--require-solve)
fi

if [ "$HAS_KEY" = true ]; then
  args+=(--expect-unlock)
elif [ "$ALLOW_LOCKED" != true ]; then
  args+=(--missing-key)
fi

echo "prefix=dojo-ci-data-$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"

"$(dirname "$0")/solve.sh" "${args[@]}"
