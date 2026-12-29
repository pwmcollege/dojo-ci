#!/usr/bin/env bash
# Check that a failing challenge still fails. Prints only what went wrong.

set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(dirname "$here")
dojo="$here/fixture-dojo"
image=${FIXTURE_IMAGE:-dojo-ci/fixture:latest}
fail=0

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Every check below passes when a run fails, so a harness that cannot run at all
# would pass all of them. Prove a good solve still passes first.
if ! "$root/bin/boot-and-solve.sh" "$dojo" basics plain-server \
       "$image" false "$dojo/tests_private/basics/plain-server/solve" >/dev/null 2>&1; then
  echo "the known-good solve failed; the checks below would be meaningless" >&2
  exit 1
fi

# A solve pointed at a port nothing listens on.
sed 's/1337/13999/' "$dojo/tests_private/basics/plain-server/solve" > "$work/solve"
chmod +x "$work/solve"

if "$root/bin/boot-and-solve.sh" "$dojo" basics plain-server \
     "$image" false "$work/solve" >/dev/null 2>&1; then
  echo "a solve on the wrong port passed" >&2
  fail=1
fi

# A privileged challenge without its security options. Its .init is fail-soft,
# so the boot looks clean and the server never starts.
if "$root/bin/boot-and-solve.sh" "$dojo" isolated netns-guard \
     "$image" false "$dojo/tests_private/isolated/netns-guard/solve" >/dev/null 2>&1; then
  echo "a privileged challenge passed without its security options" >&2
  fail=1
fi

# A dojo missing a solve, under --require-solve.
cp -a "$dojo" "$work/dojo"
rm "$work/dojo/tests_private/basics/plain-server/solve"

if "$root/bin/test-solve.sh" "$work/dojo" --attempts 1 --require-solve \
     --results "$work/results" >/dev/null 2>&1; then
  echo "a dojo with a missing solve passed under --require-solve" >&2
  fail=1
fi

exit "$fail"
