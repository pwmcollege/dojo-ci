#!/usr/bin/env bash
# Check a dojo repo: resolve every challenge, pick the ones a change affects,
# boot each one as production does, and run its tests as the student.
#
#   solve.sh <dojo-dir> [options]
#
#   --since <ref>        only challenges affected by changes since <ref>
#   --only <mod/chal>    only this challenge (repeatable)
#   --attempts <n>       retries for a failing test, fresh container each time (default 2)
#   --require-solve      fail if a selected challenge has no usable solve
#   --tests-dir <dir>    where tests live, relative to the dojo (default tests)
#   --timeout <seconds>  how long one test may run (default 60); tests that drive
#                        a browser need more
#   --results <dir>      where to write per-challenge logs (default <dojo>/../dojo-ci-results)
#
# Tests sit outside the challenge tree, in two parallel trees:
#
#   <tests-dir>/private/<module>/<challenge>/solve   has to print the flag
#   <tests-dir>/public/<module>/<challenge>/test     has to exit 0
#
# Private solves are usually git-crypt encrypted. Without the key they stay
# locked and only the public tests run, which is the point of having them.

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
timeout=60
require_solve=0
tests_dir=tests
results=""
only=()

while [ $# -gt 0 ]; do
  case $1 in
    -h|--help) usage ;;
    --since) since=$2; shift 2 ;;
    --only) only+=("$2"); shift 2 ;;
    --attempts) attempts=$2; shift 2 ;;
    --require-solve) require_solve=1; shift ;;
    --tests-dir) tests_dir=$2; shift 2 ;;
    --timeout) timeout=$2; shift 2 ;;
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
    --specs "$specs" --changed "$changed" --tests-dir "$tests_dir" > "$selected" || exit 1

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
"$python" "$here/plan.py" "$specs" "$selected" "$dojo_dir" "$tests_dir" > "$plan" || exit 1

[ -s "$plan" ] || {
  echo "empty plan" >&2
  exit 1
}

# An encrypted file still carries git-crypt's header, so a locked solve reads as
# a script with no shebang. Say so instead of reporting it as broken.
state() {
  [ -f "$1" ] || { echo missing; return; }
  [ "$(head -c 9 "$1" 2>/dev/null | tail -c 8)" = GITCRYPT ] && { echo locked; return; }
  echo ok
}

locked="$results/locked-solves.txt"
untested="$results/untested.txt"
nosolve="$results/no-solve.txt"
badpublic="$results/unusable-public-tests.txt"
: > "$locked"
: > "$untested"
: > "$nosolve"
: > "$badpublic"

while IFS=$'\t' read -r m c image priv solve public; do
  solve_state=$(state "$solve")
  public_state=$(state "$public")

  [ "$solve_state" = locked ] && echo "$m/$c" >> "$locked"
  [ "$solve_state" = ok ] || echo "$m/$c" >> "$nosolve"
  [ "$solve_state" = ok ] || solve=-

  # A public test is committed in the clear, so an encrypted one is a filter
  # pointed at the wrong tree. Dropping it quietly would test less than it says.
  [ "$public_state" = locked ] && echo "$m/$c" >> "$badpublic"
  [ "$public_state" = ok ] || public=-

  if [ "$solve" = - ] && [ "$public" = - ]; then
    echo "$m/$c" >> "$untested"
    continue
  fi

  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$m" "$c" "$image" "$priv" "$solve" "$public"
done < "$plan" > "$plan.runnable"

mv "$plan.runnable" "$plan"

count_lines() {
  local n
  n=$(grep -c . "$1" 2>/dev/null || true)
  echo "${n:-0}"
}

nlocked=$(count_lines "$locked")
nuntested=$(count_lines "$untested")
nnosolve=$(count_lines "$nosolve")
nbadpublic=$(count_lines "$badpublic")

if [ "$nbadpublic" -gt 0 ]; then
  echo "$nbadpublic public test(s) locked by git-crypt; public/ must stay in the clear:" >&2
  sed 's/^/  /' "$badpublic" >&2
  exit 1
fi

if [ "$nlocked" -gt 0 ]; then
  echo "$nlocked solve(s) still locked by git-crypt:"
  sed 's/^/  /' "$locked"
fi

if [ "$nuntested" -gt 0 ]; then
  echo "no test of any kind for $nuntested of $count selected challenge(s):"
  sed 's/^/  /' "$untested"
fi

if [ "$require_solve" -eq 1 ] && [ "$nnosolve" -gt 0 ]; then
  echo "--require-solve: $nnosolve challenge(s) have no usable solve" >&2
  sed 's/^/  /' "$nosolve" >&2
  exit 1
fi

runnable=$(count_lines "$plan")

if [ "$runnable" -eq 0 ]; then
  echo "nothing runnable for any selected challenge; nothing to test"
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

IFS=$'\t' read -r module challenge image privileged solve public <<<"$1"

log="$RESULTS/logs/$module~$challenge.log"
started=$SECONDS

record_time() { echo $(( SECONDS - started )) > "$RESULTS/time/$module~$challenge"; }

for attempt in $(seq 1 "$ATTEMPTS"); do
  INIT_LOG="$RESULTS/logs/$module~$challenge.init.log" \
    "$HERE/boot-and-run.sh" "$DOJO_DIR" "$module" "$challenge" "$image" "$privileged" "$solve" "$public" \
    >"$log" 2>&1
  rc=$?

  # A leak or any other policy failure is not a flake. Stop retrying it.
  if [ "$rc" -eq 3 ]; then
    break
  fi

  if [ "$rc" -eq 0 ]; then
    [ "$attempt" -gt 1 ] && echo "FLAKY    $module/$challenge  (passed on attempt $attempt)" >&2

    # Docker writes warnings to the same log, so find the verdict line rather
    # than reading whichever line landed first.
    verdict=$(grep -m1 -E "^(SOLVED|CHECKED)  " "$log")

    if [ -z "$verdict" ]; then
      echo "BUG      $module/$challenge  (exit 0 with no verdict line)" >&2
      cat "$log" >&2
      echo failed > "$RESULTS/status/$module~$challenge"
      record_time
      exit 1
    fi

    echo "${verdict%% *}" | tr '[:upper:]' '[:lower:]' > "$RESULTS/status/$module~$challenge"
    record_time
    printf '%s\n' "$verdict"
    exit 0
  fi
done

echo "failed" > "$RESULTS/status/$module~$challenge"
record_time
cat "$log" >&2

exit 1
INNER

chmod +x "$runner"
mkdir -p "$results/logs" "$results/status" "$results/time"

export RESULTS=$results HERE=$here DOJO_DIR=$dojo_dir ATTEMPTS=$attempts
export TEST_TIMEOUT=$timeout

start=$SECONDS
tr '\n' '\0' < "$plan" | xargs -0 -n1 -P "$jobs" "$runner"
dispatch=$?
elapsed=$(( SECONDS - start ))

# A challenge that failed is an ordinary result: GNU xargs reports it as 123,
# BSD xargs as 1. Anything else means xargs itself gave up. Either way the
# verdict count below is what decides, so this is only a hint for the log.
case $dispatch in
  0|1|123) ;;
  *) echo "the runner did not finish the queue (xargs exit $dispatch)" >&2 ;;
esac

tally() { grep -rlx "$1" "$results/status" 2>/dev/null | wc -l | tr -d ' '; }

solved=$(tally solved)
checked=$(tally checked)
failed=$(tally failed)

echo
echo "$solved solved, $checked checked, $failed failed, $nuntested untested, ${elapsed}s"

accounted=$(( solved + checked + failed ))

if [ "$accounted" -ne "$runnable" ]; then
  echo "only $accounted of $runnable challenge(s) reported a verdict" >&2

  comm -13 <(find "$results/status" -type f | sed 's|.*/||; s|~|/|' | sort) \
           <(cut -f1,2 "$plan" | tr '\t' '/' | sort) | sed 's|^|  NO VERDICT  |' >&2

  failed=$(( failed + runnable - accounted ))
fi

[ "$failed" -gt 0 ] && grep -rlx failed "$results/status" | sed 's|.*/||; s|~|/|; s|^|  FAILED  |'

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  fmt_time() {
    if [ "$1" -lt 0 ]; then echo "n/a"; return; fi
    if [ "$1" -ge 60 ]; then printf '%dm %02ds' $(( $1 / 60 )) $(( $1 % 60 )); else printf '%ds' "$1"; fi
  }

  # One row per challenge: module, challenge, verdict, seconds. A challenge with
  # no test of any kind never runs, so it has no status or time; list it too.
  data="$results/summary.tsv"
  : > "$data"

  for f in "$results"/status/*; do
    [ -e "$f" ] || continue
    name=${f##*/}
    printf '%s\t%s\t%s\t%s\n' \
      "${name%%~*}" "${name#*~}" "$(cat "$f")" "$(cat "$results/time/$name" 2>/dev/null || echo -1)" >> "$data"
  done

  while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    printf '%s\t%s\tuntested\t-1\n' "${entry%%/*}" "${entry#*/}" >> "$data"
  done < "$untested"

  {
    echo "## Solve summary"
    echo
    echo "✅ $solved solved &nbsp; 🟡 $checked checked &nbsp; ❌ $failed failed &nbsp; ⚪ $nuntested untested"
    echo
    echo "$runnable of $total challenges tested in $(fmt_time "$elapsed")."
    echo
    echo "### Solve time by module"
    echo
    echo "| Module | Passed | Solve time |"
    echo "| --- | --- | --- |"
    awk -F'\t' '
      function fmt(s){ if(s<0) return "n/a"; if(s>=60) return int(s/60)"m "sprintf("%02d",s%60)"s"; return s"s" }
      { if(!($1 in seen)){ seen[$1]=1; order[++n]=$1 }
        total[$1]++; if($4>0) secs[$1]+=$4; if($3=="solved"||$3=="checked") pass[$1]++ }
      END{ for(i=1;i<=n;i++){ m=order[i]; printf "| `%s` | %d / %d | %s |\n", m, pass[m], total[m], fmt(secs[m]) } }' "$data"
    echo
    echo "<details><summary>All challenges</summary>"
    echo
    echo "| Challenge | Result | Time |"
    echo "| --- | --- | --- |"
    sort -t "$(printf '\t')" -k4,4 -rn "$data" | awk -F'\t' '
      function fmt(s){ if(s<0) return "n/a"; if(s>=60) return int(s/60)"m "sprintf("%02d",s%60)"s"; return s"s" }
      BEGIN{ label["solved"]="✅ Solved"; label["checked"]="🟡 Checked"; label["failed"]="❌ Failed"; label["untested"]="⚪ No test" }
      { printf "| `%s/%s` | %s | %s |\n", $1, $2, label[$3], fmt($4) }'
    echo
    echo "</details>"

    if [ "$failed" -gt 0 ]; then
      echo
      echo "**Failed**"
      echo

      # shellcheck disable=SC2016  # the backticks are Markdown, not a subshell
      grep -rlx failed "$results/status" | sed 's|.*/||; s|~|/|; s|^|- `|; s|$|`|'
    fi

    if [ "$nlocked" -gt 0 ]; then
      echo
      echo "<details><summary>Locked: $nlocked solve(s) encrypted by git-crypt</summary>"
      echo

      # shellcheck disable=SC2016  # the backticks are Markdown, not a subshell
      sed 's|^|- `|; s|$|`|' "$locked"

      echo
      echo "</details>"
    fi
  } >> "$GITHUB_STEP_SUMMARY"
fi

[ "$failed" -eq 0 ]
