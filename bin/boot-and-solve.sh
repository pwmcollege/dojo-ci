#!/usr/bin/env bash
# Boot one challenge the way dojo-init does, then run its solve as the student.
# Passes only if the solve's output contains the exact flag made for this run.
#
#   boot-and-solve.sh <dojo-dir> <module> <challenge> <image> <privileged> <solve>
#
# INIT_LOG captures the boot output; it defaults to stderr.

set -euo pipefail

dojo_dir=$1 module=$2 challenge=$3 image=$4 privileged=$5 solve=$6

# 30 seconds for .init is production's own limit.
init_timeout=30
solve_timeout=60

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
python=${PYTHON:-python3}
container="dojoci-$module-$challenge-$$"

[ -d "$dojo_dir/$module/$challenge" ] || {
  echo "MISSING  $module/$challenge  (no challenge directory)" >&2
  exit 1
}

# docker cp would copy a symlink as a symlink, leaving a dangling path inside.
if [ -L "$solve" ]; then
  solve=$("$python" -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$solve")
fi

[ -f "$solve" ] || {
  echo "NOSOLVE  $module/$challenge  (no solve at $solve)" >&2
  exit 1
}

[ "$(head -c2 "$solve")" = '#!' ] || {
  echo "NOSOLVE  $module/$challenge  (solve has no shebang: $solve)" >&2
  exit 1
}

flag=$("$python" "$here/flagen.py")

# runc's default apparmor and seccomp profiles block the namespace and netfilter
# work privileged challenges do. Without both unconfined they boot broken and
# almost all of them still report success.
caps=(--cap-add SYS_PTRACE)

if [ "$privileged" = "true" ]; then
  caps+=(--cap-add SYS_ADMIN --cap-add NET_ADMIN
         --security-opt apparmor=unconfined --security-opt seccomp=unconfined)
fi

docker run -d --rm --name "$container" --platform linux/amd64 \
  --user 0 --hostname "$module~$challenge" --workdir /home/hacker \
  --add-host challenge.localhost:127.0.0.1 --add-host hacker.localhost:127.0.0.1 \
  --add-host vm:127.0.0.1 --sysctl net.ipv4.ip_unprivileged_port_start=1024 \
  --pids-limit 1024 --cpus 4 --memory 4g "${caps[@]}" \
  --entrypoint sh "$image" -c 'mkdir -p /challenge && exec sleep 1h' >/dev/null

trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT

# Wait for the entrypoint's mkdir.
for _ in $(seq 1 100); do
  docker exec "$container" test -d /challenge 2>/dev/null && break
  sleep 0.1
done

docker exec "$container" test -d /challenge || {
  echo "BOOTFAIL $module/$challenge  (container never created /challenge)" >&2
  exit 1
}

"$python" "$here/challenge-tar.py" "$dojo_dir/$module/$challenge" "$dojo_dir" |
  docker cp - "$container:/challenge"

# The whole dojo-init contract in one exec. Script in argv, so stdin carries only
# the flag. `-exec \;` not `+`: `+` fails if any one invocation did, which under
# `set -e` turns a passing challenge into a FAIL.
docker exec -i -e INIT_TIMEOUT="$init_timeout" "$container" bash -c '
set -e

find /challenge/ -mindepth 1 -exec chown root:root {} \;
find /challenge/ -mindepth 1 -exec chmod 4755 {} \;

grep -q "^hacker:" /etc/passwd || echo "hacker:x:1000:1000:hacker:/home/hacker:/bin/bash" >>/etc/passwd
grep -q "^hacker:" /etc/group  || echo "hacker:x:1000:" >>/etc/group

mkdir -p /home/hacker/.config
chown 1000:1000 /home/hacker /home/hacker/.config
chmod 755 /home/hacker /home/hacker/.config

mkdir -p /run/challenge
ln -sfT /challenge/bin /run/challenge/bin

read -r -t 5 flag && printf "%s\n" "$flag" | install -m 400 /dev/stdin /flag
test -s /flag

if [ -x /challenge/.init ]; then
  PATH="/run/challenge/bin:$PATH" timeout -k 10 "$INIT_TIMEOUT" /challenge/.init
fi
' <<<"$flag" >"${INIT_LOG:-/dev/stderr}" 2>&1

# Assign first: grep -q ending a pipeline can win the race and report success.
leaks=$(docker exec "$container" sh -c 'tr "\0" "\n" </proc/1/environ | grep -ci flag || true')

[ "$leaks" = 0 ] || {
  echo "LEAK     $module/$challenge  (flag reached PID 1's environment)" >&2
  exit 1
}

# Outside /challenge, so the tar step can never ship it to students.
docker cp "$solve" "$container:/tmp/solve"

docker exec "$container" test -s /tmp/solve || {
  echo "BOOTFAIL $module/$challenge  (solve did not land in the container)" >&2
  exit 1
}

docker exec "$container" chmod 0555 /tmp/solve

set +e
output=$(docker exec -u 1000 -w /home/hacker "$container" timeout "$solve_timeout" /tmp/solve 2>&1)
rc=$?
set -e

if [[ $output == *"$flag"* ]]; then
  echo "SOLVED   $module/$challenge"
  exit 0
fi

{
  echo "FAILED   $module/$challenge  (solve exit $rc)"
  echo "solve output, last 40 lines:"
  printf '%s\n' "$output" | tail -40
} >&2

exit 1
