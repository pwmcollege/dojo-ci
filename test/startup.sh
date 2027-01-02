#!/usr/bin/env bash

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
image=${FIXTURE_IMAGE:-dojo-ci/fixture:latest}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

dojo="$work/dojo"
tests="$dojo/tests/public/basic/startup"
mkdir -p "$dojo/basic/startup" "$tests"

cat > "$dojo/dojo.yml" <<EOF
image: $image
modules: [{id: basic, challenges: [{id: startup}]}]
EOF

cat > "$dojo/basic/startup/.init" <<'INIT'
#!/bin/bash
python3 - <<'PY' &
import socket
import time

time.sleep(0.75)
with socket.create_server(("127.0.0.1", 8081)) as server:
    with server.accept()[0] as connection:
        connection.sendall(b"ready\n")
PY
INIT

# A readiness probe that connects would consume the only response.
cat > "$tests/test" <<'TEST'
#!/bin/bash
set -e
read -r status < /dev/tcp/127.0.0.1/8081
test "$status" = ready
TEST

cp "$tests/test" "$tests/test_failure"
echo 'exit 17' >> "$tests/test_failure"
chmod +x "$dojo/basic/startup/.init" "$tests/"*

for engine in docker cli; do
  results="$work/$engine"
  if "$root/bin/solve.sh" "$dojo" --engine "$engine" --results "$results" \
      --workers 2 --attempts 1 --timeout 5 >"$work/log" 2>&1; then
    echo "Unexpected pass for test_failure ($engine)" >&2
    exit 1
  fi

  if ! grep -q 'test exit 17' "$work/log"; then
    cat "$work/log" >&2
    exit 1
  fi

  python3 - "$results/summary.json" <<'PY'
import json
import sys

with open(sys.argv[1]) as stream:
    tests = json.load(stream)["results"][0]["tests"]

verdicts = {test["name"]: test["verdict"] for test in tests}
assert verdicts == {"test": "checked", "test_failure": "failed"}, tests
for test in tests:
    attempt, = test["details"]
    assert attempt["init"] >= 0.75, attempt
    assert attempt["script"] is not None, attempt
PY

  echo "Background startup passed ($engine)"
done
