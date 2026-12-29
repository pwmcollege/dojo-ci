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

solve="$dojo/tests/private/basics/plain-server/solve"
public="$dojo/tests/public/basics/plain-server/test"

boot() { "$root/bin/boot-and-run.sh" "$dojo" "$@" >/dev/null 2>&1; }

# Every check below passes when a run fails, so a harness that cannot run at all
# would pass all of them. Prove a good challenge still passes first.
if ! boot basics plain-server "$image" false "$solve" "$public"; then
  echo "the known-good challenge failed; the checks below would be meaningless" >&2
  exit 1
fi

# A solve pointed at a port nothing listens on.
sed 's/1337/13999/' "$solve" > "$work/wrong-port"
chmod +x "$work/wrong-port"

if boot basics plain-server "$image" false "$work/wrong-port" -; then
  echo "a solve on the wrong port passed" >&2
  fail=1
fi

# A privileged challenge without its security options. Its .init is fail-soft,
# so the boot looks clean and the server never starts.
if boot isolated netns-guard "$image" false \
     "$dojo/tests/private/isolated/netns-guard/solve" -; then
  echo "a privileged challenge passed without its security options" >&2
  fail=1
fi

# A public test that fails.
printf '#!/bin/sh\nexit 3\n' > "$work/failing-test"
chmod +x "$work/failing-test"

if boot basics plain-server "$image" false - "$work/failing-test"; then
  echo "a failing public test passed" >&2
  fail=1
fi

# A public test that prints what the service returns. The same script is a valid
# solve; in public/ it publishes the answer to anyone reading the CI log.
cp "$solve" "$work/leaky-test"
chmod +x "$work/leaky-test"

if boot basics plain-server "$image" false - "$work/leaky-test"; then
  echo "a public test that printed the flag passed" >&2
  fail=1
fi

# A public test that both prints the flag and fails. The leak check has to come
# before anything prints the output, or the failure dump publishes the answer.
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
  echo "a public test that leaked and failed passed" >&2
  fail=1
elif grep -q 'pwn\.college{' <<<"$out"; then
  echo "the failure dump printed the flag" >&2
  fail=1
fi

# A public test that prints the flag split across lines.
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
  echo "a public test that printed the flag across two lines passed" >&2
  fail=1
fi

# A dojo missing a solve, under --require-solve.
cp -a "$dojo" "$work/dojo"
rm "$work/dojo/tests/private/basics/plain-server/solve"

if "$root/bin/solve.sh" "$work/dojo" --attempts 1 --require-solve \
     --results "$work/results" >/dev/null 2>&1; then
  echo "a dojo with a missing solve passed under --require-solve" >&2
  fail=1
fi

# A solve still encrypted counts as no solve, not as a broken one.
printf '\000GITCRYPT\000ciphertext' > "$work/dojo/tests/private/basics/plain-server/solve"

if "$root/bin/solve.sh" "$work/dojo" --attempts 1 --require-solve \
     --results "$work/results" >/dev/null 2>&1; then
  echo "a locked solve passed under --require-solve" >&2
  fail=1
fi

# With the solve locked, the public test still has to run. A run that quietly
# tested nothing would also exit 0, so check the count, not just the status.
if ! out=$("$root/bin/solve.sh" "$work/dojo" --attempts 1 --only basics/plain-server \
             --results "$work/results" 2>&1); then
  echo "a locked solve with a working public test did not pass" >&2
  fail=1
elif ! grep -q '0 solved, 1 checked' <<<"$out"; then
  echo "a locked solve ran no public test:" >&2
  printf '%s\n' "$out" | tail -3 >&2
  fail=1
fi

# An encrypted public test means the git-crypt filter covers the wrong tree.
printf '\000GITCRYPT\000ciphertext' > "$work/dojo/tests/public/basics/plain-server/test"

if "$root/bin/solve.sh" "$work/dojo" --attempts 1 --only basics/plain-server \
     --results "$work/results" >/dev/null 2>&1; then
  echo "an encrypted public test passed" >&2
  fail=1
fi

exit "$fail"
