#!/usr/bin/env bash

set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
bin=$(dirname "$here")/bin
dojo="$here/fixture-dojo"
python=${PYTHON:-python3}
fail=0

specs=$(mktemp)
trap 'rm -f "$specs"' EXIT
"$python" "$bin/dojo-spec.py" "$dojo" > "$specs" || exit 1

check() {
  local changed=$1 expected=$2 got

  got=$(printf '%s\n' "$changed" |
    "$python" "$bin/affected.py" "$dojo" --specs "$specs" --changed - 2>/dev/null |
    sort | tr '\n' ' ')

  if [ "$got" != "$expected" ]; then
    echo "$changed: expected [$expected] got [$got]" >&2
    fail=1
  fi
}

check "basics/plain-server/server" \
      "basics/plain-server basics/shared-server "

check "basics/module.yml" \
      "basics/plain-server basics/shared-server basics/student-starts-it "

check "dojo.yml" \
      "basics/plain-server basics/shared-server basics/student-starts-it isolated/netns-guard "

check "tests/private/isolated/netns-guard/solve" \
      "isolated/netns-guard "

check "tests/public/isolated/netns-guard/test" \
      "isolated/netns-guard "

# Shared test target
check "tests/public/basics/plain-server/test" \
      "basics/plain-server basics/shared-server "

check "tests/private/basics/plain-server/solve" \
      "basics/plain-server basics/shared-server "

# Symlink change
check "tests/public/basics/shared-server/test" \
      "basics/shared-server "

check "tests/public/README.md" ""

check "README.md" ""

exit "$fail"
