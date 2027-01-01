#!/usr/bin/env bash

set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(dirname "$here")
dojo="$here/fixture-dojo"
image=${FIXTURE_IMAGE:-dojo-ci/fixture:latest}
fail=0

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

solve="$dojo/tests/private/basics/plain-server/solve"
public="$dojo/tests/public/basics/plain-server/test"

boot() { "$root/bin/boot-and-run.sh" "$dojo" "$@" >/dev/null 2>&1; }

# Confirm the fixture works before checking expected failures.
if ! boot basics plain-server "$image" false "$solve" "$public"; then
  echo "Baseline failed" >&2
  exit 1
fi

# Unused port
sed 's/1337/13999/' "$solve" > "$work/wrong-port"
chmod +x "$work/wrong-port"

if boot basics plain-server "$image" false "$work/wrong-port" -; then
  echo "Unexpected pass: unused port" >&2
  fail=1
fi

# Missing runtime options
if TEST_TIMEOUT=10 boot isolated netns-guard "$image" false \
     "$dojo/tests/private/isolated/netns-guard/solve" -; then
  echo "Unexpected pass: missing runtime options" >&2
  fail=1
fi

# Nonzero exit
printf '#!/bin/sh\nexit 3\n' > "$work/failing-test"
chmod +x "$work/failing-test"

if boot basics plain-server "$image" false - "$work/failing-test"; then
  echo "Unexpected pass: public test exit 3" >&2
  fail=1
fi

# Flag in public output
cp "$solve" "$work/leaky-test"
chmod +x "$work/leaky-test"

if boot basics plain-server "$image" false - "$work/leaky-test"; then
  echo "Unexpected pass: flag in public output" >&2
  fail=1
fi

# Flag in failure output
cat > "$work/leak-and-fail" <<'EOF'
#!/usr/bin/env python3
import socket
import sys

with socket.create_connection(("127.0.0.1", 1337), timeout=5) as connection:
    print(connection.recv(4096).decode())

sys.exit(1)
EOF
chmod +x "$work/leak-and-fail"

if out=$("$root/bin/boot-and-run.sh" "$dojo" basics plain-server \
           "$image" false - "$work/leak-and-fail" 2>&1 >/dev/null); then
  echo "Unexpected pass: flag in failure output" >&2
  fail=1
elif grep -q 'pwn\.college{' <<<"$out"; then
  echo "Flag in failure log" >&2
  fail=1
fi

# Multiline output
cat > "$work/chunked-leak" <<'EOF'
#!/usr/bin/env python3
import socket

with socket.create_connection(("127.0.0.1", 1337), timeout=5) as connection:
    data = connection.recv(4096).decode().strip()

half = len(data) // 2
print(data[:half])
print(data[half:])
EOF
chmod +x "$work/chunked-leak"

if boot basics plain-server "$image" false - "$work/chunked-leak"; then
  echo "Unexpected pass: multiline flag" >&2
  fail=1
fi

# Missing required test
cp -a "$dojo" "$work/dojo"
rm "$work/dojo/tests/private/basics/plain-server/solve"

if "$root/bin/solve.sh" "$work/dojo" --attempts 1 --require-solve \
     --results "$work/results" >/dev/null 2>&1; then
  echo "Unexpected pass: missing private test" >&2
  fail=1
fi

# Locked required test
printf '\000GITCRYPT\000ciphertext' > "$work/dojo/tests/private/basics/plain-server/solve"

if "$root/bin/solve.sh" "$work/dojo" --attempts 1 --require-solve \
     --results "$work/results" >/dev/null 2>&1; then
  echo "Unexpected pass: locked private test" >&2
  fail=1
fi

# Public test fallback
if ! out=$("$root/bin/solve.sh" "$work/dojo" --attempts 1 --only basics/plain-server \
             --results "$work/results" 2>&1); then
  echo "Public test failed" >&2
  fail=1
elif ! grep -q '0 solved, 1 checked' <<<"$out"; then
  echo "Missing public test result" >&2
  printf '%s\n' "$out" | tail -3 >&2
  fail=1
fi

# Locked public test
printf '\000GITCRYPT\000ciphertext' > "$work/dojo/tests/public/basics/plain-server/test"

if "$root/bin/solve.sh" "$work/dojo" --attempts 1 --only basics/plain-server \
     --results "$work/results" >/dev/null 2>&1; then
  echo "Unexpected pass: locked public test" >&2
  fail=1
fi

exit "$fail"
