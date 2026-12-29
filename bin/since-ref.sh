#!/usr/bin/env bash
# Work out the ref to diff against, and write it to GITHUB_OUTPUT as `since`.
# An empty value means test everything.
#
#   MODE=auto|all BASE_REF=... BEFORE=... since-ref.sh

set -euo pipefail

mode=${MODE:-auto}
base_ref=${BASE_REF:-}
before=${BEFORE:-}
empty_sha=0000000000000000000000000000000000000000

emit() {
  echo "since=$1" >> "${GITHUB_OUTPUT:-/dev/stdout}"
  echo "${2:-testing everything}"
}

if [ "$mode" != "auto" ]; then
  emit "" "mode=$mode, testing everything"
  exit 0
fi

if [ -n "$base_ref" ]; then
  git fetch --quiet origin "$base_ref"
  emit "origin/$base_ref" "comparing against origin/$base_ref"
  exit 0
fi

if [ -n "$before" ] && [ "$before" != "$empty_sha" ] &&
   git cat-file -e "$before^{commit}" 2>/dev/null; then
  emit "$before" "comparing against $before"
  exit 0
fi

# First push, or a force-push past the old tip. Testing everything is slower
# than it needs to be; testing nothing would pass without checking.
emit "" "no usable base commit, testing everything"
