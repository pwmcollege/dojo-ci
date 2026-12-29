#!/usr/bin/env bash
# Test-solve a dojo repo: resolve every challenge, pick the ones a change
# affects, boot each one as production does, and run its solve as the student.
#
#   test-solve.sh <dojo-dir> [options]
#
#   --since <ref>        only challenges affected by changes since <ref>
#   --only <mod/chal>    only this challenge (repeatable)
#   --attempts <n>       retries for a failing solve, fresh container each time (default 2)
#   --require-solve      fail if a selected challenge has no solve script
#   --solves-dir <dir>   where solves live, relative to the dojo (default tests_private)
#   --results <dir>      where to write per-challenge logs (default <dojo>/../dojo-ci-results)
#
# A solve is <solves-dir>/<module>/<challenge>/solve, outside the challenge tree.

set -uo pipefail

usage() {
  sed -n '2,/^$/p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

case ${1:-} in
  -h|--help) usage ;;
  "") usage 2 ;;
esac

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
python=${PYTHON:-python3}

dojo_dir=$1
shift
dojo_dir=$(cd "$dojo_dir" && pwd)

since=""
attempts=2
require_solve=0
solves_dir=tests_private
results=""
only=()

while [ $# -gt 0 ]; do
  case $1 in
    -h|--help) usage ;;
    --since) since=$2; shift 2 ;;
    --only) only+=("$2"); shift 2 ;;
    --attempts) attempts=$2; shift 2 ;;
    --require-solve) require_solve=1; shift ;;
    --solves-dir) solves_dir=$2; shift 2 ;;
    --results) results=$2; shift 2 ;;
    *) echo "unknown option: $1" >&2; usage 2 ;;
  esac
done

# Booting is I/O-bound, so oversubscribe. Past 16 in flight the sweep stops
# getting faster.
cores=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)
jobs=$(( cores * 4 ))
[ "$jobs" -gt 16 ] && jobs=16

results=${results:-$(dirname "$dojo_dir")/dojo-ci-results}
rm -rf "$results"
mkdir -p "$results"

specs="$results/specs.jsonl"
"$python" "$here/dojo-spec.py" "$dojo_dir" > "$specs" || exit 1

total=$(wc -l < "$specs" | tr -d ' ')
echo "resolved $total challenges in $dojo_dir"

selected="$results/selected.txt"

if [ "${#only[@]}" -gt 0 ]; then
  printf '%s\n' "${only[@]}" > "$selected"

elif [ -n "$since" ]; then
  changed="$results/changed.txt"

  # --relative: git reports repo-root-relative paths, and the dojo may be deeper.
  git -C "$dojo_dir" diff --name-only --relative "$since" -- . > "$changed" || {
    echo "cannot diff against $since" >&2
    exit 1
  }

  echo "changed paths: $(wc -l < "$changed" | tr -d ' ')"
  "$python" "$here/affected.py" "$dojo_dir" \
    --specs "$specs" --changed "$changed" --solves-dir "$solves_dir" > "$selected" || exit 1

else
  "$python" "$here/dojo-spec.py" "$dojo_dir" --keys > "$selected" || exit 1
fi

count=$(grep -c . "$selected" 2>/dev/null || true)
count=${count:-0}

if [ "$count" -eq 0 ]; then
  echo "no challenges affected by this change; nothing to test"
  exit 0
fi

echo "selected $count challenge(s), $jobs in flight, $attempts attempt(s) each"

plan="$results/plan.tsv"
"$python" "$here/plan.py" "$specs" "$selected" "$dojo_dir" "$solves_dir" > "$plan" || exit 1

[ -s "$plan" ] || {
  echo "empty plan" >&2
  exit 1
}

missing="$results/missing-solves.txt"

cut -f1,2,5 "$plan" | while IFS=$'\t' read -r m c s; do
  [ -f "$s" ] || echo "$m/$c"
done > "$missing"

nmissing=$(grep -c . "$missing" 2>/dev/null || true)
nmissing=${nmissing:-0}

if [ "$nmissing" -gt 0 ]; then
  echo "no solve script for $nmissing of $count selected challenge(s):"
  sed 's/^/  /' "$missing"

  if [ "$require_solve" -eq 1 ]; then
    echo "--require-solve: $nmissing challenge(s) have no solve" >&2
    exit 1
  fi

  # Untested is not passed. Drop them from the run; they are reported above.
  awk -F'\t' 'NR==FNR { skip[$0]; next } !(($1 "/" $2) in skip)' "$missing" "$plan" > "$plan.testable"
  mv "$plan.testable" "$plan"
fi

runnable=$(grep -c . "$plan" 2>/dev/null || true)
runnable=${runnable:-0}

if [ "$runnable" -eq 0 ]; then
  echo "no solves for any selected challenge; nothing to test"
  exit 0
fi

# Concurrent pulls of one multi-gigabyte image gain nothing.
cut -f3 "$plan" | sort -u | while read -r image; do
  docker image inspect "$image" >/dev/null 2>&1 && continue

  echo "pulling $image"

  docker pull --platform linux/amd64 -q "$image" >/dev/null || {
    echo "cannot pull $image" >&2
    exit 1
  }
done || exit 1

if awk -F'\t' '$4 == "true" { found = 1 } END { exit !found }' "$plan"; then
  image=$(awk -F'\t' '$4 == "true" { print $3; exit }' "$plan")

  echo "runtime preflight: $image"
  "$here/preflight.sh" "$image" || exit 1
  echo
fi

runner="$results/run-one.sh"

cat > "$runner" <<'INNER'
#!/usr/bin/env bash

set -uo pipefail

IFS=$'\t' read -r module challenge image privileged solve <<<"$1"

log="$RESULTS/logs/$module~$challenge.log"

for attempt in $(seq 1 "$ATTEMPTS"); do
  INIT_LOG="$RESULTS/logs/$module~$challenge.init.log" \
    "$HERE/boot-and-solve.sh" "$DOJO_DIR" "$module" "$challenge" "$image" "$privileged" "$solve" \
    >"$log" 2>&1
  rc=$?

  if [ "$rc" -eq 0 ]; then
    [ "$attempt" -gt 1 ] && echo "FLAKY    $module/$challenge  (passed on attempt $attempt)" >&2

    echo "pass" > "$RESULTS/status/$module~$challenge"
    sed -n '1p' "$log"
    exit 0
  fi
done

echo "fail" > "$RESULTS/status/$module~$challenge"
cat "$log" >&2

exit 1
INNER

chmod +x "$runner"
mkdir -p "$results/logs" "$results/status"

export RESULTS=$results HERE=$here DOJO_DIR=$dojo_dir ATTEMPTS=$attempts

start=$SECONDS
tr '\n' '\0' < "$plan" | xargs -0 -n1 -P "$jobs" "$runner"
elapsed=$(( SECONDS - start ))

passed=$(grep -rlx pass "$results/status" 2>/dev/null | wc -l | tr -d ' ')
failed=$(grep -rlx fail "$results/status" 2>/dev/null | wc -l | tr -d ' ')

echo
echo "$passed passed, $failed failed, $nmissing untested, ${elapsed}s"

[ "$failed" -gt 0 ] && grep -rlx fail "$results/status" | sed 's|.*/||; s|~|/|; s|^|  FAILED  |'

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Test solve"
    echo
    echo "| result | count |"
    echo "| --- | --- |"
    echo "| passed | $passed |"
    echo "| failed | $failed |"
    echo "| untested (no solve) | $nmissing |"
    echo
    echo "\`$runnable\` of \`$total\` challenges tested in ${elapsed}s."

    if [ "$failed" -gt 0 ]; then
      echo
      echo "**Failed:**"

      # shellcheck disable=SC2016  # the backticks are Markdown, not a subshell
      grep -rlx fail "$results/status" | sed 's|.*/||; s|~|/|; s|^|- `|; s|$|`|'
    fi

    if [ "$nmissing" -gt 0 ]; then
      echo
      echo "<details><summary>$nmissing selected challenge(s) have no solve</summary>"
      echo

      # shellcheck disable=SC2016  # the backticks are Markdown, not a subshell
      sed 's|^|- `|; s|$|`|' "$missing"

      echo
      echo "</details>"
    fi
  } >> "$GITHUB_STEP_SUMMARY"
fi

[ "$failed" -eq 0 ]
